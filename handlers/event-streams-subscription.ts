/**
 * Lambda handler for CloudFormation Custom Resource: Twilio Event Streams Subscription
 *
 * Uses the official Twilio Node.js SDK to manage Subscription lifecycle.
 *
 * Expected ResourceProperties:
 *   - TwilioCredentialsSecretArn: string (Secrets Manager ARN with TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN)
 *   - Description: string
 *   - SinkSid: string (DGxxxx)
 *   - Types: Array<{ type: string; schema_version?: number }>
 */

import { accountClient } from "./credentials";

// CloudFormation passes custom resource properties as strings, so a schema
// version arrives as "3".
function typesOf(props: Record<string, any>): Array<{ type: string; schema_version?: number }> {
  return (props.Types as any[]).map((t) =>
    t.schema_version === undefined
      ? { type: t.type }
      : { type: t.type, schema_version: Number(t.schema_version) },
  );
}

export async function handler(
  event: AWSCDKAsyncCustomResource.OnEventRequest,
): Promise<AWSCDKAsyncCustomResource.OnEventResponse> {
  const props = event.ResourceProperties;
  const client = await accountClient(props.TwilioCredentialsSecretArn);

  switch (event.RequestType) {
    case "Create": {
      const subscription = await client.events.v1.subscriptions.create({
        description: props.Description,
        sinkSid: props.SinkSid,
        types: typesOf(props),
      });

      return {
        PhysicalResourceId: subscription.sid,
        Data: {
          SubscriptionSid: subscription.sid,
        },
      };
    }

    case "Update": {
      const subscriptionSid = event.PhysicalResourceId;
      const oldProps = event.OldResourceProperties || {};

      // If the SinkSid changed, we must replace (Twilio doesn't allow
      // changing the sink on an existing subscription).
      if (oldProps.SinkSid !== props.SinkSid) {
        const subscription = await client.events.v1.subscriptions.create({
          description: props.Description,
          sinkSid: props.SinkSid,
          types: typesOf(props),
        });

        return {
          PhysicalResourceId: subscription.sid,
          Data: {
            SubscriptionSid: subscription.sid,
          },
        };
      }

      // Update description
      await client.events.v1.subscriptions(subscriptionSid).update({
        description: props.Description,
      });

      // Reconcile event types if they changed
      const typesChanged = JSON.stringify(oldProps.Types) !== JSON.stringify(props.Types);

      if (typesChanged) {
        const desired = typesOf(props);
        const existingEvents = await client.events.v1
          .subscriptions(subscriptionSid)
          .subscribedEvents.list();
        const existingByType = new Map(existingEvents.map((e) => [e.type, e]));
        const desiredTypes = new Set(desired.map((t) => t.type));

        // Add new types first: Twilio rejects removing the only type on a
        // subscription, so it must never be emptied mid-reconcile.
        for (const eventType of desired) {
          const existing = existingByType.get(eventType.type);
          const schemaVersion = eventType.schema_version;

          if (!existing) {
            await client.events.v1.subscriptions(subscriptionSid).subscribedEvents.create({
              type: eventType.type,
              schemaVersion,
            });
          } else if (schemaVersion !== undefined && existing.schemaVersion !== schemaVersion) {
            await client.events.v1
              .subscriptions(subscriptionSid)
              .subscribedEvents(eventType.type)
              .update({ schemaVersion });
          }
        }

        // Then remove types that are no longer subscribed
        for (const existing of existingEvents) {
          if (!desiredTypes.has(existing.type)) {
            await client.events.v1
              .subscriptions(subscriptionSid)
              .subscribedEvents(existing.type)
              .remove();
          }
        }
      }

      return {
        PhysicalResourceId: subscriptionSid,
        Data: {
          SubscriptionSid: subscriptionSid,
        },
      };
    }

    case "Delete": {
      const subscriptionSid = event.PhysicalResourceId;

      if (!subscriptionSid?.startsWith("DF")) {
        return {};
      }

      try {
        await client.events.v1.subscriptions(subscriptionSid).remove();
      } catch (err: any) {
        if (err?.status !== 404) {
          throw err;
        }
      }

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
