/**
 * Lambda handler for CloudFormation Custom Resource: Twilio Event Streams Sink
 *
 * Uses the official Twilio Node.js SDK to manage Sink lifecycle.
 *
 * Expected ResourceProperties:
 *   - TwilioCredentialsSecretArn: string (Secrets Manager ARN with TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN)
 *   - Description: string
 *   - SinkType: 'kinesis' | 'webhook' | 'segment'
 *   - SinkConfiguration: object
 */

import { accountClient } from "./credentials";

export async function handler(
  event: AWSCDKAsyncCustomResource.OnEventRequest,
): Promise<AWSCDKAsyncCustomResource.OnEventResponse> {
  const props = event.ResourceProperties;
  const client = await accountClient(props.TwilioCredentialsSecretArn);

  switch (event.RequestType) {
    case "Create": {
      const sink = await client.events.v1.sinks.create({
        description: props.Description,
        sinkType: props.SinkType,
        sinkConfiguration: props.SinkConfiguration,
      });

      return {
        PhysicalResourceId: sink.sid,
        Data: {
          SinkSid: sink.sid,
          Status: sink.status,
          SinkType: sink.sinkType,
        },
      };
    }

    case "Update": {
      const sinkSid = event.PhysicalResourceId;
      const oldProps = event.OldResourceProperties || {};

      // Twilio only allows updating Description on a Sink.
      // If SinkType or SinkConfiguration changed, we must replace.
      const sinkTypeChanged = oldProps.SinkType !== props.SinkType;
      const configChanged =
        JSON.stringify(oldProps.SinkConfiguration) !== JSON.stringify(props.SinkConfiguration);

      if (sinkTypeChanged || configChanged) {
        // Returning a new PhysicalResourceId triggers CloudFormation
        // to issue a Delete for the old resource after the new one succeeds.
        const sink = await client.events.v1.sinks.create({
          description: props.Description,
          sinkType: props.SinkType,
          sinkConfiguration: props.SinkConfiguration,
        });

        return {
          PhysicalResourceId: sink.sid,
          Data: {
            SinkSid: sink.sid,
            Status: sink.status,
            SinkType: sink.sinkType,
          },
        };
      }

      // Description-only update
      const sink = await client.events.v1.sinks(sinkSid).update({
        description: props.Description,
      });

      return {
        PhysicalResourceId: sinkSid,
        Data: {
          SinkSid: sink.sid,
          Status: sink.status,
          SinkType: sink.sinkType,
        },
      };
    }

    case "Delete": {
      const sinkSid = event.PhysicalResourceId;

      // Guard: if the SID doesn't look valid, skip.
      // This happens when Create failed and CFN sends a cleanup Delete.
      if (!sinkSid?.startsWith("DG")) {
        return {};
      }

      try {
        await client.events.v1.sinks(sinkSid).remove();
      } catch (err: any) {
        if (err?.status === 404) {
          // Already deleted — fine during cleanup/rollback
          return {};
        }

        // Sink is in use — delete attached subscriptions first, then retry
        if (err?.status === 409 || err?.message?.includes("in use")) {
          const subscriptions = await client.events.v1.subscriptions.list();
          for (const sub of subscriptions.filter((s) => s.sinkSid === sinkSid)) {
            await client.events.v1.subscriptions(sub.sid).remove();
          }
          await client.events.v1.sinks(sinkSid).remove();
        } else {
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
