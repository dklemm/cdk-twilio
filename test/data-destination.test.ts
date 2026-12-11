import { beforeEach, expect, test, vi } from "vitest";
import { handler, uuidv7 } from "../handlers/data-destination";

vi.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: class {
    send = async () => ({
      SecretString: JSON.stringify({ TWILIO_API_KEY: "SK1", TWILIO_API_SECRET: "s3cret" }),
    });
  },
  GetSecretValueCommand: class {},
}));

const HOST = "destinations.dublin.ie1.twilio.com";
const props = {
  TwilioCredentialsSecretArn: "arn:secret",
  Host: HOST,
  Name: "ie1 Voice Insights to Kinesis",
  DestinationType: "amazon-kinesis",
  Config: { arn: "arn:aws:kinesis:eu-west-1:1:stream/s" },
  // As CloudFormation passes them: numbers become strings.
  EventTypes: [{ eventType: "com.twilio.voice.insights.call-event.gateway", schemaVersion: "3" }],
};

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: any;
}
let sent: Sent[];
let replies: Record<string, { status: number; json?: unknown; etag?: string }>;

beforeEach(() => {
  sent = [];
  replies = {};
  global.fetch = vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    sent.push({
      method,
      url,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const reply = replies[`${method} ${url}`] ?? {
      status: 200,
      json: {},
      etag: `etag-of-${url.split("/").at(-1)}`,
    };
    return {
      status: reply.status,
      ok: reply.status < 300,
      headers: {
        get: (name: string) => (name.toLowerCase() === "etag" ? (reply.etag ?? null) : null),
      },
      text: async () => (reply.json === undefined ? "" : JSON.stringify(reply.json)),
    };
  }) as unknown as typeof fetch;
});

const operation = (name: string, resultId: string) => {
  const statusUrl = `https://${HOST}/v1/ControlPlane/Operations/${name}`;
  replies[`GET ${statusUrl}`] = { status: 200, json: { status: "COMPLETED", resultId } };
  return { status: 202, json: { status: "PENDING", statusUrl } };
};

test("uuidv7 has version 7 and the variant bits", () => {
  expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("create makes the destination, then its subscription, and waits for both", async () => {
  replies[`POST https://${HOST}/v1/ControlPlane/Destinations`] = operation("op1", "tde_dest_1");
  replies[`POST https://${HOST}/v1/ControlPlane/Subscriptions`] = operation("op2", "tde_sub_1");

  const result = await handler({
    RequestType: "Create",
    PhysicalResourceId: "",
    ResourceProperties: props,
  });

  expect(result).toEqual({
    PhysicalResourceId: "tde_dest_1/tde_sub_1",
    Data: { DestinationId: "tde_dest_1", SubscriptionId: "tde_sub_1" },
  });
  const posts = sent.filter((s) => s.method === "POST");
  expect(posts[0].body).toEqual({
    destinationType: "amazon-kinesis",
    name: props.Name,
    config: props.Config,
  });
  expect(posts[1].body).toEqual({
    description: props.Name,
    destinationId: "tde_dest_1",
    eventTypes: [{ eventType: "com.twilio.voice.insights.call-event.gateway", schemaVersion: 3 }],
  });
  expect(posts.every((p) => /^[0-9a-f-]{36}$/.test(p.headers["Idempotency-Key"]))).toBe(true);
  expect(posts[0].headers.Authorization).toBe(
    `Basic ${Buffer.from("SK1:s3cret").toString("base64")}`,
  );
});

test("a failed subscription removes the destination it was for", async () => {
  replies[`POST https://${HOST}/v1/ControlPlane/Destinations`] = operation("op1", "tde_dest_1");
  replies[`POST https://${HOST}/v1/ControlPlane/Subscriptions`] = {
    status: 400,
    json: { message: "Bad request" },
  };

  await expect(
    handler({ RequestType: "Create", PhysicalResourceId: "", ResourceProperties: props }),
  ).rejects.toThrow("400");
  expect(sent.at(-1)).toMatchObject({
    method: "DELETE",
    url: `https://${HOST}/v1/ControlPlane/Destinations/tde_dest_1`,
    headers: expect.objectContaining({ "If-Match": "etag-of-tde_dest_1" }),
  });
});

test("a failed operation fails the request", async () => {
  const statusUrl = `https://${HOST}/v1/ControlPlane/Operations/op1`;
  replies[`POST https://${HOST}/v1/ControlPlane/Destinations`] = {
    status: 202,
    json: { statusUrl },
  };
  replies[`GET ${statusUrl}`] = {
    status: 200,
    json: { status: "FAILED", error: { message: "cannot assume role" } },
  };

  await expect(
    handler({ RequestType: "Create", PhysicalResourceId: "", ResourceProperties: props }),
  ).rejects.toThrow("cannot assume role");
});

test("new event types update the subscription in place", async () => {
  const next = {
    ...props,
    EventTypes: [
      ...props.EventTypes,
      { eventType: "com.twilio.voice.insights.call-summary.complete", schemaVersion: "10" },
    ],
  };

  const result = await handler({
    RequestType: "Update",
    PhysicalResourceId: "tde_dest_1/tde_sub_1",
    ResourceProperties: next,
    OldResourceProperties: props,
  });

  expect(result.PhysicalResourceId).toBe("tde_dest_1/tde_sub_1");
  const url = `https://${HOST}/v1/ControlPlane/Subscriptions/tde_sub_1`;
  expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([`GET ${url}`, `PATCH ${url}`]);
  expect(sent[1].headers["If-Match"]).toBe("etag-of-tde_sub_1");
  expect(sent[1].body.eventTypes).toHaveLength(2);
});

test("a changed destination makes a new pair, leaving the old for CloudFormation to delete", async () => {
  replies[`POST https://${HOST}/v1/ControlPlane/Destinations`] = operation("op1", "tde_dest_2");
  replies[`POST https://${HOST}/v1/ControlPlane/Subscriptions`] = operation("op2", "tde_sub_2");
  const next = { ...props, Config: { arn: "arn:aws:kinesis:eu-west-1:1:stream/other" } };

  const result = await handler({
    RequestType: "Update",
    PhysicalResourceId: "tde_dest_1/tde_sub_1",
    ResourceProperties: next,
    OldResourceProperties: props,
  });

  expect(result.PhysicalResourceId).toBe("tde_dest_2/tde_sub_2");
  expect(sent.some((s) => s.method === "DELETE")).toBe(false);
});

test("delete removes the subscription, then the destination, each with its ETag", async () => {
  const sub = `https://${HOST}/v1/ControlPlane/Subscriptions/tde_sub_1`;
  const dest = `https://${HOST}/v1/ControlPlane/Destinations/tde_dest_1`;
  replies[`DELETE ${sub}`] = operation("op1", "tde_sub_1");
  replies[`DELETE ${dest}`] = operation("op2", "tde_dest_1");

  await handler({
    RequestType: "Delete",
    PhysicalResourceId: "tde_dest_1/tde_sub_1",
    ResourceProperties: props,
  });

  expect(
    sent.filter((s) => !s.url.includes("/Operations/")).map((s) => `${s.method} ${s.url}`),
  ).toEqual([`GET ${sub}`, `DELETE ${sub}`, `GET ${dest}`, `DELETE ${dest}`]);
  expect(sent.find((s) => s.method === "DELETE")!.headers["If-Match"]).toBe("etag-of-tde_sub_1");
});

test("delete takes a 404 as already gone", async () => {
  replies[`GET https://${HOST}/v1/ControlPlane/Subscriptions/tde_sub_1`] = { status: 404 };

  await handler({
    RequestType: "Delete",
    PhysicalResourceId: "tde_dest_1/tde_sub_1",
    ResourceProperties: props,
  });

  expect(sent.map((s) => s.method)).toEqual(["GET", "GET", "DELETE"]);
});

test("delete after a failed create does nothing", async () => {
  await handler({
    RequestType: "Delete",
    PhysicalResourceId: "arn:aws:cloudformation:somewhere",
    ResourceProperties: props,
  });
  expect(sent).toEqual([]);
});

test("a response without an id fails the create", async () => {
  replies[`POST https://${HOST}/v1/ControlPlane/Destinations`] = { status: 201, json: {} };
  await expect(
    handler({ RequestType: "Create", PhysicalResourceId: "", ResourceProperties: props }),
  ).rejects.toThrow("no destinationId");
});

test("polling stops before the Lambda times out", async () => {
  const statusUrl = `https://${HOST}/v1/ControlPlane/Operations/op1`;
  replies[`POST https://${HOST}/v1/ControlPlane/Destinations`] = {
    status: 202,
    json: { statusUrl },
  };
  replies[`GET ${statusUrl}`] = { status: 200, json: { status: "RUNNING" } };

  const lambda = { getRemainingTimeInMillis: () => 16_000 }; // 1 s left after the margin
  await expect(
    handler({ RequestType: "Create", PhysicalResourceId: "", ResourceProperties: props }, lambda),
  ).rejects.toThrow("still running when the handler ran out of time");
  expect(sent.filter((s) => s.url === statusUrl)).toHaveLength(1);
});

test("a failed clean-up still reports why the create failed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  replies[`POST https://${HOST}/v1/ControlPlane/Destinations`] = operation("op1", "tde_dest_1");
  replies[`POST https://${HOST}/v1/ControlPlane/Subscriptions`] = {
    status: 400,
    json: { message: "Bad event type" },
  };
  replies[`GET https://${HOST}/v1/ControlPlane/Destinations/tde_dest_1`] = {
    status: 500,
    json: {},
  };

  await expect(
    handler({ RequestType: "Create", PhysicalResourceId: "", ResourceProperties: props }),
  ).rejects.toThrow("Bad event type");
  expect(console.error).toHaveBeenCalledWith(
    "Could not delete destination tde_dest_1",
    expect.any(Error),
  );
});
