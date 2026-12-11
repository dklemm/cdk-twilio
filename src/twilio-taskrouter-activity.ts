import { Construct } from "constructs";
import * as cdk from "aws-cdk-lib";
import * as cr from "aws-cdk-lib/custom-resources";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { handlerFunction } from "./handler-function";
import type { TwilioRegion } from "./twilio-taskrouter-workspace";

// ─── Construct Props ─────────────────────────────────────────────────────────

export interface TwilioTaskRouterActivityProps {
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

  /** The SID (WSxxxx) of the Workspace this Activity belongs to. */
  readonly workspaceSid: string;

  /**
   * A human-readable name for the Activity, e.g. "Available", "Break",
   * "Wrap-Up". Up to 64 characters. Mutable.
   */
  readonly friendlyName: string;

  /**
   * Whether Workers in this Activity are eligible to receive Tasks.
   * Immutable in the Twilio API — changing it replaces the Activity.
   * @default false
   */
  readonly available?: boolean;

  /**
   * Override the Lambda function timeout.
   * @default Duration.seconds(30)
   */
  readonly timeout?: cdk.Duration;
}

// ─── Construct ───────────────────────────────────────────────────────────────

/**
 * CDK Construct for a Twilio TaskRouter Activity (a Worker state).
 *
 * `available` is create-only in the Twilio API, so toggling it triggers a
 * replacement: a new Activity is created and CloudFormation deletes the old one.
 *
 * @example
 * const wrapUp = new TwilioTaskRouterActivity(this, 'WrapUp', {
 *   twilioCredentialsSecret: secret,
 *   region: 'ie1',
 *   edge: 'dublin',
 *   workspaceSid: workspace.workspaceSid,
 *   friendlyName: 'Wrap-Up',
 *   available: false,
 * });
 */
export class TwilioTaskRouterActivity extends Construct {
  /** The Twilio Activity SID (WAxxxx) */
  public readonly activitySid: string;

  constructor(scope: Construct, id: string, props: TwilioTaskRouterActivityProps) {
    super(scope, id);

    const onEventHandler = handlerFunction(
      this,
      "ActivityHandler",
      "activity",
      props.timeout ?? cdk.Duration.seconds(30),
    );

    props.twilioCredentialsSecret.grantRead(onEventHandler);

    const provider = new cr.Provider(this, "ActivityProvider", {
      onEventHandler,
    });

    const resource = new cdk.CustomResource(this, "ActivityResource", {
      serviceToken: provider.serviceToken,
      properties: {
        TwilioCredentialsSecretArn: props.twilioCredentialsSecret.secretArn,
        Region: props.region,
        Edge: props.edge,
        WorkspaceSid: props.workspaceSid,
        FriendlyName: props.friendlyName,
        Available: props.available,
      },
    });

    this.activitySid = resource.getAttString("ActivitySid");
  }
}
