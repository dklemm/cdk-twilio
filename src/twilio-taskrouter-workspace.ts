import { Construct } from "constructs";
import * as cdk from "aws-cdk-lib";
import * as cr from "aws-cdk-lib/custom-resources";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { handlerFunction } from "./handler-function";
import {
  TwilioTaskRouterActivity,
  TwilioTaskRouterActivityProps,
} from "./twilio-taskrouter-activity";
import {
  TwilioTaskRouterTaskQueue,
  TwilioTaskRouterTaskQueueProps,
} from "./twilio-taskrouter-taskqueue";
import {
  TwilioTaskRouterWorkflow,
  TwilioTaskRouterWorkflowProps,
} from "./twilio-taskrouter-workflow";

// ─── TaskRouter Types ────────────────────────────────────────────────────────

/**
 * Twilio regions where TaskRouter is available. A Workspace is pinned to the
 * region it was created in; changing the region replaces the Workspace.
 */
export type TwilioRegion = "us1" | "ie1" | "au1";

/** Order in which Workers are assigned Tasks from Task Queues */
export type QueueOrder = "FIFO" | "LIFO";

// ─── Construct Props ─────────────────────────────────────────────────────────

export interface TwilioTaskRouterWorkspaceProps {
  /**
   * A Secrets Manager secret containing the Twilio credentials: TWILIO_ACCOUNT_SID
   * plus either TWILIO_API_KEY and TWILIO_API_SECRET (required for ie1 and au1,
   * preferred when present) or TWILIO_AUTH_TOKEN (us1 only).
   */
  readonly twilioCredentialsSecret: secretsmanager.ISecret;

  /**
   * The Twilio region to create the Workspace in.
   * TaskRouter Workspaces are region-specific; changing this replaces the
   * Workspace (a new one is created in the target region, then the old one
   * is deleted).
   * @default us1 (Twilio's default region)
   */
  readonly region?: TwilioRegion;

  /**
   * The Twilio network edge to route API calls through. Required for regions
   * whose API hostname includes an edge segment (e.g. the IE1 region is served
   * from the `dublin` edge: `taskrouter.dublin.ie1.twilio.com`). Omit for the
   * default us1 region.
   * @default no edge (us1)
   */
  readonly edge?: string;

  /** A human-readable name for the Workspace. Should not contain PII. */
  readonly friendlyName: string;

  /**
   * URL Twilio calls when a TaskRouter event occurs in this Workspace.
   * @default no event callbacks
   */
  readonly eventCallbackUrl?: string;

  /**
   * Space-separated list of event types to send to eventCallbackUrl,
   * e.g. "task.created task.canceled worker.activity.update".
   * @default all events
   */
  readonly eventsFilter?: string;

  /**
   * Whether Workers can handle multiple Tasks at the same time.
   * @default true (Twilio's default for new Workspaces)
   */
  readonly multiTaskEnabled?: boolean;

  /**
   * Order in which Workers are assigned Tasks: FIFO or LIFO.
   * @default "FIFO"
   */
  readonly prioritizeQueueOrder?: QueueOrder;

  /**
   * The template Twilio sets the Workspace up from. `NONE` gives it Twilio's
   * default Activities (Offline, Available and others); `FIFO` adds a
   * TaskQueue and Workflow, which this stack doesn't manage. Only applied at
   * creation time; changing it replaces the Workspace.
   * @default "NONE"
   */
  readonly template?: string;

  /**
   * Optional: override the Lambda function timeout.
   * @default Duration.seconds(30)
   */
  readonly timeout?: cdk.Duration;
}

/** What a Workspace's `add…` methods fill in for its Activities, TaskQueues and Workflows. */
export type WorkspaceSetting = "twilioCredentialsSecret" | "region" | "edge" | "workspaceSid";

// ─── Construct ───────────────────────────────────────────────────────────────

/**
 * CDK Construct for a Twilio TaskRouter Workspace.
 *
 * The Workspace is created in the Twilio region given by `region` (us1, ie1,
 * or au1). Because Workspaces cannot move between regions, a region change
 * is a replacement: the new Workspace is created first, then CloudFormation
 * deletes the old one.
 *
 * @example
 * const workspace = new TwilioTaskRouterWorkspace(this, 'CallCenter', {
 *   twilioCredentialsSecret: secret,
 *   region: 'ie1',
 *   edge: 'dublin',
 *   friendlyName: 'Call Center',
 *   multiTaskEnabled: true,
 *   prioritizeQueueOrder: 'FIFO',
 * });
 *
 * const wrapUp = workspace.addActivity('WrapUp', { friendlyName: 'Wrap-Up' });
 * const support = workspace.addTaskQueue('Support', { friendlyName: 'Support' });
 * workspace.addWorkflow('Inbound', {
 *   friendlyName: 'Inbound',
 *   configuration: { task_routing: { default_filter: { queue: support.taskQueueSid } } },
 * });
 *
 * new cdk.CfnOutput(this, 'WorkspaceSid', { value: workspace.workspaceSid });
 */
export class TwilioTaskRouterWorkspace extends Construct {
  /** The Twilio Workspace SID (WSxxxx) */
  public readonly workspaceSid: string;
  /** The SID of the Workspace's default "Offline" Activity */
  public readonly defaultActivitySid: string;
  /** The SID of the Activity Workers are moved to when a reservation times out */
  public readonly timeoutActivitySid: string;

  private readonly parent: Construct;
  private readonly settings: Pick<TwilioTaskRouterActivityProps, WorkspaceSetting>;

  constructor(scope: Construct, id: string, props: TwilioTaskRouterWorkspaceProps) {
    super(scope, id);

    const onEventHandler = handlerFunction(
      this,
      "WorkspaceHandler",
      "workspace",
      props.timeout ?? cdk.Duration.seconds(30),
    );

    props.twilioCredentialsSecret.grantRead(onEventHandler);

    const provider = new cr.Provider(this, "WorkspaceProvider", {
      onEventHandler,
    });

    const resource = new cdk.CustomResource(this, "WorkspaceResource", {
      serviceToken: provider.serviceToken,
      properties: {
        TwilioCredentialsSecretArn: props.twilioCredentialsSecret.secretArn,
        Region: props.region,
        Edge: props.edge,
        FriendlyName: props.friendlyName,
        EventCallbackUrl: props.eventCallbackUrl,
        EventsFilter: props.eventsFilter,
        MultiTaskEnabled: props.multiTaskEnabled,
        PrioritizeQueueOrder: props.prioritizeQueueOrder,
        Template: props.template,
      },
    });

    this.workspaceSid = resource.getAttString("WorkspaceSid");
    this.defaultActivitySid = resource.getAttString("DefaultActivitySid");
    this.timeoutActivitySid = resource.getAttString("TimeoutActivitySid");

    this.parent = scope;
    this.settings = {
      twilioCredentialsSecret: props.twilioCredentialsSecret,
      region: props.region,
      edge: props.edge,
      workspaceSid: this.workspaceSid,
    };
  }

  // The add… methods create their construct beside the Workspace, in the scope
  // the Workspace was created in, not inside it. So `workspace.addActivity('X')`
  // makes the same resources, with the same logical ids, as
  // `new TwilioTaskRouterActivity(scope, 'X', …)`, and a stack can move to these
  // methods without CloudFormation replacing anything. The id must therefore be
  // unique in that scope.

  /** An Activity in this Workspace, created in the Workspace's scope. */
  public addActivity(
    id: string,
    props: Omit<TwilioTaskRouterActivityProps, WorkspaceSetting>,
  ): TwilioTaskRouterActivity {
    return new TwilioTaskRouterActivity(this.parent, id, { ...props, ...this.settings });
  }

  /** A TaskQueue in this Workspace, created in the Workspace's scope. */
  public addTaskQueue(
    id: string,
    props: Omit<TwilioTaskRouterTaskQueueProps, WorkspaceSetting>,
  ): TwilioTaskRouterTaskQueue {
    return new TwilioTaskRouterTaskQueue(this.parent, id, { ...props, ...this.settings });
  }

  /** A Workflow in this Workspace, created in the Workspace's scope. */
  public addWorkflow(
    id: string,
    props: Omit<TwilioTaskRouterWorkflowProps, WorkspaceSetting>,
  ): TwilioTaskRouterWorkflow {
    return new TwilioTaskRouterWorkflow(this.parent, id, { ...props, ...this.settings });
  }
}
