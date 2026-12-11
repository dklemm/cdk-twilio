/**
 * Lambda handler for CloudFormation Custom Resource: Twilio TaskRouter Workflow
 *
 * All Workflow fields are mutable, so updates happen in place. Only a change
 * of the parent Workspace forces a replacement. `Configuration` is a JSON
 * string whose routing rules reference TaskQueue SIDs.
 *
 * Expected ResourceProperties:
 *   - TwilioCredentialsSecretArn: string (Secrets Manager ARN)
 *   - Region: 'us1' | 'ie1' | 'au1' (optional)
 *   - Edge: string (optional; e.g. IE1 = 'dublin')
 *   - WorkspaceSid: string (WSxxxx)
 *   - FriendlyName: string
 *   - Configuration: string (JSON workflow configuration)
 *   - AssignmentCallbackUrl: string (optional)
 *   - FallbackAssignmentCallbackUrl: string (optional)
 *   - TaskReservationTimeout: integer (optional; arrives stringified)
 */

import { regionalClient } from "./credentials";

// CloudFormation stringifies all custom-resource properties.
function toInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isNaN(n) ? undefined : n;
}

function workflowParams(props: Record<string, any>) {
  return {
    friendlyName: props.FriendlyName,
    configuration: props.Configuration,
    assignmentCallbackUrl: props.AssignmentCallbackUrl || undefined,
    fallbackAssignmentCallbackUrl: props.FallbackAssignmentCallbackUrl || undefined,
    taskReservationTimeout: toInteger(props.TaskReservationTimeout),
  };
}

function responseData(workflow: { sid: string; friendlyName: string }) {
  return {
    WorkflowSid: workflow.sid,
    FriendlyName: workflow.friendlyName,
  };
}

export async function handler(
  event: AWSCDKAsyncCustomResource.OnEventRequest,
): Promise<AWSCDKAsyncCustomResource.OnEventResponse> {
  const props = event.ResourceProperties;
  const client = await regionalClient(props.TwilioCredentialsSecretArn, props.Region, props.Edge);

  switch (event.RequestType) {
    case "Create": {
      const workflow = await client.taskrouter.v1
        .workspaces(props.WorkspaceSid)
        .workflows.create(workflowParams(props));

      return {
        PhysicalResourceId: workflow.sid,
        Data: responseData(workflow),
      };
    }

    case "Update": {
      const workflowSid = event.PhysicalResourceId;
      const oldProps = event.OldResourceProperties || {};

      // A Workflow cannot move between Workspaces — replace on change.
      const workspaceChanged = (oldProps.WorkspaceSid || "") !== (props.WorkspaceSid || "");

      if (workspaceChanged) {
        const workflow = await client.taskrouter.v1
          .workspaces(props.WorkspaceSid)
          .workflows.create(workflowParams(props));

        return {
          PhysicalResourceId: workflow.sid,
          Data: responseData(workflow),
        };
      }

      const workflow = await client.taskrouter.v1
        .workspaces(props.WorkspaceSid)
        .workflows(workflowSid)
        .update(workflowParams(props));

      return {
        PhysicalResourceId: workflowSid,
        Data: responseData(workflow),
      };
    }

    case "Delete": {
      const workflowSid = event.PhysicalResourceId;

      // CloudFormation sends a cleanup Delete with a bogus SID when Create failed.
      if (!workflowSid?.startsWith("WW")) {
        return {};
      }

      try {
        await client.taskrouter.v1.workspaces(props.WorkspaceSid).workflows(workflowSid).remove();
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
