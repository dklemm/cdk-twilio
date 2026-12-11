/**
 * Lambda handler for CloudFormation Custom Resource: Twilio TaskRouter Activity
 *
 * Manages an Activity (Worker state) inside a Workspace. `Available` is
 * immutable in the Twilio API, so a change to it forces a replacement.
 *
 * Expected ResourceProperties:
 *   - TwilioCredentialsSecretArn: string (Secrets Manager ARN)
 *   - Region: 'us1' | 'ie1' | 'au1' (optional)
 *   - Edge: string (optional; required for regions with an edge, e.g. IE1 = 'dublin')
 *   - WorkspaceSid: string (WSxxxx)
 *   - FriendlyName: string
 *   - Available: boolean (optional; arrives stringified; create-only)
 */

import { regionalClient } from "./credentials";

// CloudFormation stringifies all custom-resource properties, so booleans
// arrive as "true"/"false".
function toBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return value === true || value === "true";
}

function responseData(activity: { sid: string; friendlyName: string }) {
  return {
    ActivitySid: activity.sid,
    FriendlyName: activity.friendlyName,
  };
}

export async function handler(
  event: AWSCDKAsyncCustomResource.OnEventRequest,
): Promise<AWSCDKAsyncCustomResource.OnEventResponse> {
  const props = event.ResourceProperties;
  const client = await regionalClient(props.TwilioCredentialsSecretArn, props.Region, props.Edge);

  switch (event.RequestType) {
    case "Create": {
      const activity = await client.taskrouter.v1.workspaces(props.WorkspaceSid).activities.create({
        friendlyName: props.FriendlyName,
        available: toBoolean(props.Available),
      });

      return {
        PhysicalResourceId: activity.sid,
        Data: responseData(activity),
      };
    }

    case "Update": {
      const activitySid = event.PhysicalResourceId;
      const oldProps = event.OldResourceProperties || {};

      // `Available` cannot be changed after creation — replace on change.
      // The Workspace it belongs to is likewise fixed.
      // Not set means false, so writing out the default replaces nothing.
      const availableChanged =
        (toBoolean(oldProps.Available) ?? false) !== (toBoolean(props.Available) ?? false);
      const workspaceChanged = (oldProps.WorkspaceSid || "") !== (props.WorkspaceSid || "");

      if (availableChanged || workspaceChanged) {
        const activity = await client.taskrouter.v1
          .workspaces(props.WorkspaceSid)
          .activities.create({
            friendlyName: props.FriendlyName,
            available: toBoolean(props.Available),
          });

        return {
          PhysicalResourceId: activity.sid,
          Data: responseData(activity),
        };
      }

      const activity = await client.taskrouter.v1
        .workspaces(props.WorkspaceSid)
        .activities(activitySid)
        .update({ friendlyName: props.FriendlyName });

      return {
        PhysicalResourceId: activitySid,
        Data: responseData(activity),
      };
    }

    case "Delete": {
      const activitySid = event.PhysicalResourceId;

      // CloudFormation sends a cleanup Delete with a bogus SID when Create failed.
      if (!activitySid?.startsWith("WA")) {
        return {};
      }

      try {
        await client.taskrouter.v1.workspaces(props.WorkspaceSid).activities(activitySid).remove();
      } catch (err: any) {
        if (err?.status === 404) {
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
