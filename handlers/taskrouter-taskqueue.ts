/**
 * Lambda handler for CloudFormation Custom Resource: Twilio TaskRouter TaskQueue
 *
 * All TaskQueue fields are mutable, so updates happen in place. Only a change
 * of the parent Workspace forces a replacement.
 *
 * Expected ResourceProperties:
 *   - TwilioCredentialsSecretArn: string (Secrets Manager ARN)
 *   - Region: 'us1' | 'ie1' | 'au1' (optional)
 *   - Edge: string (optional; e.g. IE1 = 'dublin')
 *   - WorkspaceSid: string (WSxxxx)
 *   - FriendlyName: string
 *   - AssignmentActivitySid: string (WAxxxx, optional)
 *   - ReservationActivitySid: string (WAxxxx, optional)
 *   - MaxReservedWorkers: integer (optional; arrives stringified)
 *   - TargetWorkers: string (optional)
 *   - TaskOrder: 'FIFO' | 'LIFO' (optional)
 */

import { regionalClient } from "./credentials";

// CloudFormation stringifies all custom-resource properties.
function toInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isNaN(n) ? undefined : n;
}

function taskQueueParams(props: Record<string, any>) {
  return {
    friendlyName: props.FriendlyName,
    assignmentActivitySid: props.AssignmentActivitySid || undefined,
    reservationActivitySid: props.ReservationActivitySid || undefined,
    maxReservedWorkers: toInteger(props.MaxReservedWorkers),
    // An empty string is meaningful: Tasks wait until moved or deleted.
    targetWorkers: props.TargetWorkers ?? undefined,
    taskOrder: props.TaskOrder || undefined,
  };
}

function responseData(queue: { sid: string; friendlyName: string }) {
  return {
    TaskQueueSid: queue.sid,
    FriendlyName: queue.friendlyName,
  };
}

export async function handler(
  event: AWSCDKAsyncCustomResource.OnEventRequest,
): Promise<AWSCDKAsyncCustomResource.OnEventResponse> {
  const props = event.ResourceProperties;
  const client = await regionalClient(props.TwilioCredentialsSecretArn, props.Region, props.Edge);

  switch (event.RequestType) {
    case "Create": {
      const queue = await client.taskrouter.v1
        .workspaces(props.WorkspaceSid)
        .taskQueues.create(taskQueueParams(props));

      return {
        PhysicalResourceId: queue.sid,
        Data: responseData(queue),
      };
    }

    case "Update": {
      const queueSid = event.PhysicalResourceId;
      const oldProps = event.OldResourceProperties || {};

      // A TaskQueue cannot move between Workspaces — replace on change.
      const workspaceChanged = (oldProps.WorkspaceSid || "") !== (props.WorkspaceSid || "");

      if (workspaceChanged) {
        const queue = await client.taskrouter.v1
          .workspaces(props.WorkspaceSid)
          .taskQueues.create(taskQueueParams(props));

        return {
          PhysicalResourceId: queue.sid,
          Data: responseData(queue),
        };
      }

      const queue = await client.taskrouter.v1
        .workspaces(props.WorkspaceSid)
        .taskQueues(queueSid)
        .update(taskQueueParams(props));

      return {
        PhysicalResourceId: queueSid,
        Data: responseData(queue),
      };
    }

    case "Delete": {
      const queueSid = event.PhysicalResourceId;

      // CloudFormation sends a cleanup Delete with a bogus SID when Create failed.
      if (!queueSid?.startsWith("WQ")) {
        return {};
      }

      try {
        await client.taskrouter.v1.workspaces(props.WorkspaceSid).taskQueues(queueSid).remove();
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
