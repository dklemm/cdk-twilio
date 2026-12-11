/**
 * Lambda handler for CloudFormation Custom Resource: Twilio TaskRouter Workspace
 *
 * Uses the official Twilio Node.js SDK to manage Workspace lifecycle. The
 * Twilio client is constructed with the requested region so all API calls
 * target the region the Workspace lives in.
 *
 * Expected ResourceProperties:
 *   - TwilioCredentialsSecretArn: string (Secrets Manager ARN with TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN)
 *   - Region: 'us1' | 'ie1' | 'au1' (optional; omitted = Twilio default us1)
 *   - FriendlyName: string
 *   - EventCallbackUrl: string (optional)
 *   - EventsFilter: string (optional)
 *   - MultiTaskEnabled: boolean (optional; arrives stringified)
 *   - PrioritizeQueueOrder: 'FIFO' | 'LIFO' (optional)
 *   - Template: string (optional; create-only)
 */

import { regionalClient } from "./credentials";

// CloudFormation stringifies all custom-resource properties, so booleans
// arrive as "true"/"false".
function toBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return value === true || value === "true";
}

function workspaceParams(props: Record<string, any>) {
  return {
    friendlyName: props.FriendlyName,
    eventCallbackUrl: props.EventCallbackUrl || undefined,
    eventsFilter: props.EventsFilter || undefined,
    multiTaskEnabled: toBoolean(props.MultiTaskEnabled),
    prioritizeQueueOrder: props.PrioritizeQueueOrder || undefined,
  };
}

// No region is us1, and no template is NONE.
const regionOf = (props: Record<string, any>) => props.Region || "us1";
const templateOf = (props: Record<string, any>) => props.Template || "NONE";

function responseData(workspace: {
  sid: string;
  defaultActivitySid: string;
  timeoutActivitySid: string;
  friendlyName: string;
}) {
  return {
    WorkspaceSid: workspace.sid,
    DefaultActivitySid: workspace.defaultActivitySid,
    TimeoutActivitySid: workspace.timeoutActivitySid,
    FriendlyName: workspace.friendlyName,
  };
}

export async function handler(
  event: AWSCDKAsyncCustomResource.OnEventRequest,
): Promise<AWSCDKAsyncCustomResource.OnEventResponse> {
  const props = event.ResourceProperties;
  const client = await regionalClient(props.TwilioCredentialsSecretArn, props.Region, props.Edge);

  switch (event.RequestType) {
    case "Create": {
      const workspace = await client.taskrouter.v1.workspaces.create({
        ...workspaceParams(props),
        template: props.Template || undefined,
      });

      return {
        PhysicalResourceId: workspace.sid,
        Data: responseData(workspace),
      };
    }

    case "Update": {
      const workspaceSid = event.PhysicalResourceId;
      const oldProps = event.OldResourceProperties || {};

      // A Workspace cannot move between Twilio regions, and Template is
      // only applied at creation — either change forces a replacement. Compare
      // what Twilio would do, so writing out a default replaces nothing.
      const regionChanged = regionOf(oldProps) !== regionOf(props);
      const templateChanged = templateOf(oldProps) !== templateOf(props);

      if (regionChanged || templateChanged) {
        // Returning a new PhysicalResourceId triggers CloudFormation to
        // issue a Delete for the old resource after the new one succeeds.
        // The Delete event carries the old Region, so it targets the old
        // region's API.
        const workspace = await client.taskrouter.v1.workspaces.create({
          ...workspaceParams(props),
          template: props.Template || undefined,
        });

        return {
          PhysicalResourceId: workspace.sid,
          Data: responseData(workspace),
        };
      }

      const workspace = await client.taskrouter.v1
        .workspaces(workspaceSid)
        .update(workspaceParams(props));

      return {
        PhysicalResourceId: workspaceSid,
        Data: responseData(workspace),
      };
    }

    case "Delete": {
      const workspaceSid = event.PhysicalResourceId;

      // Guard: if the SID doesn't look valid, skip.
      // This happens when Create failed and CFN sends a cleanup Delete.
      if (!workspaceSid?.startsWith("WS")) {
        return {};
      }

      try {
        await client.taskrouter.v1.workspaces(workspaceSid).remove();
      } catch (err: any) {
        if (err?.status === 404) {
          // Already deleted — fine during cleanup/rollback
          return {};
        }
        throw err;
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
