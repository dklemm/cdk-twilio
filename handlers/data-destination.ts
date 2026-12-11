/**
 * Lambda handler for CloudFormation Custom Resource: a Twilio Data Destination
 * and its one Subscription.
 *
 * Data Destinations (private beta) has its own JSON API, not in the Twilio SDK.
 * Every create needs a UUIDv7 Idempotency-Key, every change or delete the
 * resource's current ETag as If-Match, and creates, deletes and event-type
 * changes answer 202 with an operation to poll until it ends.
 *
 * Expected ResourceProperties:
 *   - TwilioCredentialsSecretArn: string (TWILIO_API_KEY + TWILIO_API_SECRET for the
 *     region, or TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN)
 *   - Host: string (destinations.twilio.com, or destinations.dublin.ie1.twilio.com)
 *   - Name: string (the destination's name and the subscription's description)
 *   - DestinationType: string (e.g. amazon-kinesis)
 *   - Config: object (the destination's config, credentials included)
 *   - EventTypes: Array<{ eventType: string; schemaVersion: number }>
 *
 * PhysicalResourceId is "{destinationId}/{subscriptionId}".
 */

import { randomBytes } from "crypto";
import { readSecret } from "./credentials";

const POLL_MS = 2000;
// Stop polling this long before the Lambda would time out, so the handler can
// still report the failure (and clean up) instead of being killed mid-create.
const DEADLINE_MARGIN_MS = 15_000;

interface EventType {
  eventType: string;
  schemaVersion: number;
}

type Call = (method: string, path: string, body?: unknown) => Promise<any>;

export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = 0x70 | (b[6] & 0x0f);
  b[8] = 0x80 | (b[8] & 0x3f);
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function apiFor(secretArn: string, host: string, deadline: number): Promise<Call> {
  const s = await readSecret(secretArn);
  // A regional host (ie1) takes only that region's API key, as TaskRouter does.
  const user = s.TWILIO_API_KEY
    ? `${s.TWILIO_API_KEY}:${s.TWILIO_API_SECRET}`
    : `${s.TWILIO_ACCOUNT_SID}:${s.TWILIO_AUTH_TOKEN}`;
  const headers = { Authorization: `Basic ${Buffer.from(user).toString("base64")}` };

  async function send(
    method: string,
    url: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) {
    const res = await fetch(url, {
      method,
      headers:
        body === undefined
          ? { ...headers, ...extra }
          : {
              ...headers,
              ...extra,
              "Content-Type": "application/json",
              "Idempotency-Key": uuidv7(),
            },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      ok: res.ok,
      etag: res.headers.get("etag"),
      json: text ? JSON.parse(text) : null,
      text,
    };
  }

  return async (method, path, body) => {
    const url = `https://${host}${path}`;
    const extra: Record<string, string> = {};
    if (method === "PATCH" || method === "DELETE") {
      const current = await send("GET", url);
      if (method === "DELETE" && current.status === 404) return null;
      if (!current.ok || !current.etag)
        throw new Error(`GET ${path}: ${current.status} ${current.text}`);
      extra["If-Match"] = current.etag;
    }

    const res = await send(method, url, body, extra);
    if (method === "DELETE" && res.status === 404) return null;
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${res.text}`);
    if (res.status !== 202 || !res.json?.statusUrl) return res.json;

    while (true) {
      const op = await send("GET", res.json.statusUrl);
      if (op.json?.status === "COMPLETED") return op.json;
      if (op.json?.status === "FAILED" || op.json?.status === "CANCELLED") {
        throw new Error(
          `${method} ${path}: operation ${op.json.status} ${JSON.stringify(op.json.error)}`,
        );
      }
      if (Date.now() + POLL_MS > deadline) {
        throw new Error(
          `${method} ${path}: operation ${res.json.statusUrl} still running when the handler ran out of time`,
        );
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  };
}

// CloudFormation passes custom resource properties as strings.
function eventTypesOf(props: Record<string, any>): EventType[] {
  return (props.EventTypes as any[]).map((t) => ({
    eventType: t.eventType,
    schemaVersion: Number(t.schemaVersion),
  }));
}

// A 202 ends in an operation naming the result; a 201 is the resource itself.
function idOf(result: any, key: string): string {
  const id = result?.resultId ?? result?.[key];
  if (typeof id !== "string" || !id) throw new Error(`Twilio's response has no ${key}`);
  return id;
}

async function create(call: Call, props: Record<string, any>) {
  const destination = await call("POST", "/v1/ControlPlane/Destinations", {
    destinationType: props.DestinationType,
    name: props.Name,
    config: props.Config,
  });
  const destinationId = idOf(destination, "destinationId");

  try {
    const subscription = await call("POST", "/v1/ControlPlane/Subscriptions", {
      description: props.Name,
      destinationId,
      eventTypes: eventTypesOf(props),
    });
    const subscriptionId = idOf(subscription, "subscriptionId");
    return {
      PhysicalResourceId: `${destinationId}/${subscriptionId}`,
      Data: { DestinationId: destinationId, SubscriptionId: subscriptionId },
    };
  } catch (err) {
    // CloudFormation never learns this destination's id, so it would be left behind.
    // A failed clean-up must not hide why the create failed.
    try {
      await call("DELETE", `/v1/ControlPlane/Destinations/${destinationId}`);
    } catch (cleanupErr) {
      console.error(`Could not delete destination ${destinationId}`, cleanupErr);
    }
    throw err;
  }
}

export async function handler(
  event: AWSCDKAsyncCustomResource.OnEventRequest,
  context?: { getRemainingTimeInMillis(): number },
): Promise<AWSCDKAsyncCustomResource.OnEventResponse> {
  const props = event.ResourceProperties;
  const remaining = context?.getRemainingTimeInMillis() ?? 180_000;
  const deadline = Date.now() + remaining - DEADLINE_MARGIN_MS;
  const call = await apiFor(props.TwilioCredentialsSecretArn, props.Host, deadline);

  switch (event.RequestType) {
    case "Create":
      return create(call, props);

    case "Update": {
      const old = event.OldResourceProperties || {};
      const [destinationId, subscriptionId] = event.PhysicalResourceId.split("/");
      const destinationChanged = ["Host", "Name", "DestinationType", "Config"].some(
        (k) => JSON.stringify(old[k]) !== JSON.stringify(props[k]),
      );

      // A new id makes CloudFormation delete the old pair once this succeeds.
      // Both deliver for a moment, so a consumer sees some events twice (same event id).
      if (destinationChanged) return create(call, props);

      if (JSON.stringify(old.EventTypes) !== JSON.stringify(props.EventTypes)) {
        await call("PATCH", `/v1/ControlPlane/Subscriptions/${subscriptionId}`, {
          eventTypes: eventTypesOf(props),
        });
      }
      return {
        PhysicalResourceId: event.PhysicalResourceId,
        Data: { DestinationId: destinationId, SubscriptionId: subscriptionId },
      };
    }

    case "Delete": {
      // A failed Create sends a cleanup Delete with CloudFormation's own id.
      if (!event.PhysicalResourceId?.startsWith("tde_dest_")) return {};
      const [destinationId, subscriptionId] = event.PhysicalResourceId.split("/");
      if (subscriptionId) await call("DELETE", `/v1/ControlPlane/Subscriptions/${subscriptionId}`);
      await call("DELETE", `/v1/ControlPlane/Destinations/${destinationId}`);
      return {};
    }

    default:
      throw new Error(`Unexpected request type: ${event.RequestType}`);
  }
}

// ─── Type declarations for the CDK custom resource framework ─────────────────
declare namespace AWSCDKAsyncCustomResource {
  interface OnEventRequest {
    RequestType: "Create" | "Update" | "Delete";
    PhysicalResourceId: string;
    ResourceProperties: Record<string, any>;
    OldResourceProperties?: Record<string, any>;
  }
  interface OnEventResponse {
    PhysicalResourceId?: string;
    Data?: Record<string, any>;
  }
}
