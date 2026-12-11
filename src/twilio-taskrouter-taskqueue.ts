import { Construct } from "constructs";
import * as cdk from "aws-cdk-lib";
import * as cr from "aws-cdk-lib/custom-resources";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { handlerFunction } from "./handler-function";
import type { TwilioRegion, QueueOrder } from "./twilio-taskrouter-workspace";

// ─── Construct Props ─────────────────────────────────────────────────────────

export interface TwilioTaskRouterTaskQueueProps {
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

  /** The SID (WSxxxx) of the Workspace this TaskQueue belongs to. */
  readonly workspaceSid: string;

  /** A human-readable name for the TaskQueue, e.g. "Sales", "Support". */
  readonly friendlyName: string;

  /**
   * The SID (WAxxxx) of the Activity to assign Workers to when a Task is
   * assigned to them.
   * @default the Workspace default
   */
  readonly assignmentActivitySid?: string;

  /**
   * The SID (WAxxxx) of the Activity to assign Workers to when a Task is
   * reserved for them.
   * @default the Workspace default
   */
  readonly reservationActivitySid?: string;

  /**
   * Maximum number of Workers to reserve for a Task in this queue (1–50).
   * @default 1
   */
  readonly maxReservedWorkers?: number;

  /**
   * Worker selection expression, e.g. `'"language" == "spanish"'`.
   * Empty string makes Tasks wait until moved/deleted.
   * @default "1==1" (any Worker)
   */
  readonly targetWorkers?: string;

  /**
   * Order in which Tasks are assigned to Workers: FIFO or LIFO.
   * @default "FIFO"
   */
  readonly taskOrder?: QueueOrder;

  /**
   * Override the Lambda function timeout.
   * @default Duration.seconds(30)
   */
  readonly timeout?: cdk.Duration;
}

// ─── Construct ───────────────────────────────────────────────────────────────

/**
 * CDK Construct for a Twilio TaskRouter TaskQueue.
 *
 * All fields are mutable, so updates happen in place. The queue's
 * assignment/reservation Activities are referenced by SID — create the
 * Activities first (add `addDependency` where CDK can't infer the order).
 *
 * @example
 * const sales = new TwilioTaskRouterTaskQueue(this, 'Sales', {
 *   twilioCredentialsSecret: secret,
 *   region: 'ie1',
 *   edge: 'dublin',
 *   workspaceSid: workspace.workspaceSid,
 *   friendlyName: 'Sales',
 *   targetWorkers: '"team" == "sales"',
 * });
 */
export class TwilioTaskRouterTaskQueue extends Construct {
  /** The Twilio TaskQueue SID (WQxxxx) */
  public readonly taskQueueSid: string;

  constructor(scope: Construct, id: string, props: TwilioTaskRouterTaskQueueProps) {
    super(scope, id);

    const onEventHandler = handlerFunction(
      this,
      "TaskQueueHandler",
      "taskQueue",
      props.timeout ?? cdk.Duration.seconds(30),
    );

    props.twilioCredentialsSecret.grantRead(onEventHandler);

    const provider = new cr.Provider(this, "TaskQueueProvider", {
      onEventHandler,
    });

    const resource = new cdk.CustomResource(this, "TaskQueueResource", {
      serviceToken: provider.serviceToken,
      properties: {
        TwilioCredentialsSecretArn: props.twilioCredentialsSecret.secretArn,
        Region: props.region,
        Edge: props.edge,
        WorkspaceSid: props.workspaceSid,
        FriendlyName: props.friendlyName,
        AssignmentActivitySid: props.assignmentActivitySid,
        ReservationActivitySid: props.reservationActivitySid,
        MaxReservedWorkers: props.maxReservedWorkers,
        TargetWorkers: props.targetWorkers,
        TaskOrder: props.taskOrder,
      },
    });

    this.taskQueueSid = resource.getAttString("TaskQueueSid");
  }
}
