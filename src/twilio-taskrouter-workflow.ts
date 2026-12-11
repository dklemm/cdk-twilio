import { Construct } from "constructs";
import * as cdk from "aws-cdk-lib";
import * as cr from "aws-cdk-lib/custom-resources";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { handlerFunction } from "./handler-function";
import type { TwilioRegion } from "./twilio-taskrouter-workspace";

// ─── Construct Props ─────────────────────────────────────────────────────────

export interface TwilioTaskRouterWorkflowProps {
  /**
   * A Secrets Manager secret containing the Twilio credentials.
   * Keys: TWILIO_ACCOUNT_SID, plus either TWILIO_AUTH_TOKEN (us1) or
   * TWILIO_API_KEY + TWILIO_API_SECRET (regional endpoints such as IE1).
   */
  readonly twilioCredentialsSecret: secretsmanager.ISecret;

  /**
   * The Twilio region the parent Workspace lives in. Must match the Workspace.
   * @default us1
   */
  readonly region?: TwilioRegion;

  /**
   * The Twilio network edge to route API calls through (e.g. 'dublin' for IE1).
   * Must match the parent Workspace.
   * @default no edge (us1)
   */
  readonly edge?: string;

  /** The SID (WSxxxx) of the Workspace this Workflow belongs to. */
  readonly workspaceSid: string;

  /** A human-readable name for the Workflow, e.g. "Inbound Call Workflow". */
  readonly friendlyName: string;

  /**
   * The Workflow configuration. Provide the object form (see
   * https://www.twilio.com/docs/taskrouter/workflow-configuration); it is
   * serialized to the JSON string the API expects, resolving any TaskQueue SID
   * tokens embedded in its filters/routing rules.
   *
   * @example
   * {
   *   task_routing: {
   *     filters: [],
   *     default_filter: { queue: salesQueue.taskQueueSid },
   *   },
   * }
   */
  readonly configuration: any;

  /**
   * URL that processes task assignment events.
   * @default no assignment callback
   */
  readonly assignmentCallbackUrl?: string;

  /**
   * URL called when a call to `assignmentCallbackUrl` fails.
   * @default none
   */
  readonly fallbackAssignmentCallbackUrl?: string;

  /**
   * Seconds TaskRouter waits for a confirmation response after assigning a
   * Task to a Worker. Up to 86400.
   * @default 120
   */
  readonly taskReservationTimeout?: number;

  /**
   * Override the Lambda function timeout.
   * @default Duration.seconds(30)
   */
  readonly timeout?: cdk.Duration;
}

// ─── Construct ───────────────────────────────────────────────────────────────

/**
 * CDK Construct for a Twilio TaskRouter Workflow.
 *
 * The `configuration` routing rules reference TaskQueue SIDs, so create the
 * TaskQueues first. All fields are mutable, so updates happen in place.
 *
 * @example
 * const workflow = new TwilioTaskRouterWorkflow(this, 'Inbound', {
 *   twilioCredentialsSecret: secret,
 *   region: 'ie1',
 *   edge: 'dublin',
 *   workspaceSid: workspace.workspaceSid,
 *   friendlyName: 'Inbound Call Workflow',
 *   configuration: {
 *     task_routing: { default_filter: { queue: supportQueue.taskQueueSid } },
 *   },
 * });
 */
export class TwilioTaskRouterWorkflow extends Construct {
  /** The Twilio Workflow SID (WWxxxx) */
  public readonly workflowSid: string;

  constructor(scope: Construct, id: string, props: TwilioTaskRouterWorkflowProps) {
    super(scope, id);

    const onEventHandler = handlerFunction(
      this,
      "WorkflowHandler",
      "workflow",
      props.timeout ?? cdk.Duration.seconds(30),
    );

    props.twilioCredentialsSecret.grantRead(onEventHandler);

    const provider = new cr.Provider(this, "WorkflowProvider", {
      onEventHandler,
    });

    // toJsonString resolves any CDK tokens (e.g. TaskQueue SIDs) embedded in
    // the configuration into the final JSON string at deploy time.
    const configurationJson = cdk.Stack.of(this).toJsonString(props.configuration);

    const resource = new cdk.CustomResource(this, "WorkflowResource", {
      serviceToken: provider.serviceToken,
      properties: {
        TwilioCredentialsSecretArn: props.twilioCredentialsSecret.secretArn,
        Region: props.region,
        Edge: props.edge,
        WorkspaceSid: props.workspaceSid,
        FriendlyName: props.friendlyName,
        Configuration: configurationJson,
        AssignmentCallbackUrl: props.assignmentCallbackUrl,
        FallbackAssignmentCallbackUrl: props.fallbackAssignmentCallbackUrl,
        TaskReservationTimeout: props.taskReservationTimeout,
      },
    });

    this.workflowSid = resource.getAttString("WorkflowSid");
  }
}
