import { Construct } from "constructs";
import * as cdk from "aws-cdk-lib";
import * as cr from "aws-cdk-lib/custom-resources";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { handlerFunction } from "./handler-function";

// ─── Sink Configuration Types ────────────────────────────────────────────────

export interface KinesisSinkConfiguration {
  /** ARN of the Kinesis stream */
  readonly arn: string;
  /** ARN of the IAM role with write access to the Kinesis stream */
  readonly role_arn: string;
  /** External ID for cross-account role assumption */
  readonly external_id: string;
}

export interface WebhookSinkConfiguration {
  /** The destination URL for webhook delivery */
  readonly destination: string;
  /** HTTP method: POST or GET */
  readonly method: "POST" | "GET";
}

export interface SegmentSinkConfiguration {
  /** Segment write key for the source */
  readonly write_key: string;
}

export type SinkConfiguration =
  KinesisSinkConfiguration | WebhookSinkConfiguration | SegmentSinkConfiguration;

export type SinkType = "kinesis" | "webhook" | "segment";

// ─── Subscription Types ─────────────────────────────────────────────────────

export interface SubscribedEventType {
  /**
   * The event type identifier in reverse DNS format.
   * @example "com.twilio.messaging.inbound-message.received"
   */
  readonly type: string;

  /**
   * The schema version to use. Omit to use the latest available version.
   * @default latest
   */
  readonly schema_version?: number;
}

export interface AddSubscriptionOptions {
  /** A human-readable description for this Subscription */
  readonly description: string;

  /** The event types (and optional schema versions) to subscribe to */
  readonly eventTypes: SubscribedEventType[];

  /**
   * Optional: override the Lambda function timeout.
   * Updates involve multiple sequential API calls, so allow more time. All of a
   * sink's subscriptions share one Lambda, so only the first call's value counts.
   * @default Duration.minutes(2)
   */
  readonly timeout?: cdk.Duration;
}

// ─── Construct Props ─────────────────────────────────────────────────────────

export interface TwilioEventStreamsSinkProps {
  /**
   * A Secrets Manager secret containing the Twilio credentials.
   * The secret JSON must have keys: TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN
   */
  readonly twilioCredentialsSecret: secretsmanager.ISecret;

  /** A human-readable description for this Sink. Should not contain PII. */
  readonly description: string;

  /** The sink type: kinesis, webhook, or segment */
  readonly sinkType: SinkType;

  /**
   * Configuration object — shape depends on sinkType. It is stored in plain
   * text in the CloudFormation template and the custom resource's logs, so a
   * Segment write key or a webhook URL with a token in it is readable there.
   */
  readonly sinkConfiguration: SinkConfiguration;

  /**
   * Optional: override the Lambda function timeout.
   * @default Duration.seconds(30)
   */
  readonly timeout?: cdk.Duration;
}

// ─── Construct ───────────────────────────────────────────────────────────────

/**
 * CDK Construct for a Twilio Event Streams Sink with inline subscriptions.
 *
 * @example
 * const sink = new TwilioEventStreamsSink(this, 'KinesisSink', {
 *   twilioCredentialsSecret: secret,
 *   description: 'Kinesis sink for all events',
 *   sinkType: 'kinesis',
 *   sinkConfiguration: { arn, role_arn, external_id },
 * });
 *
 * sink.addSubscription('Messaging', {
 *   description: 'All messaging events',
 *   eventTypes: [
 *     { type: 'com.twilio.messaging.inbound-message.received' },
 *   ],
 * });
 */
export class TwilioEventStreamsSink extends Construct {
  /** The Twilio Sink SID (DGxxxx) */
  public readonly sinkSid: string;
  /** The status of the Sink after creation */
  public readonly status: string;

  private readonly credentialsSecretArn: string;
  private readonly sinkResource: cdk.CustomResource;
  private subscriptionProvider?: cr.Provider;

  constructor(
    scope: Construct,
    id: string,
    private readonly props: TwilioEventStreamsSinkProps,
  ) {
    super(scope, id);

    this.credentialsSecretArn = props.twilioCredentialsSecret.secretArn;

    const onEventHandler = handlerFunction(
      this,
      "SinkHandler",
      "sink",
      props.timeout ?? cdk.Duration.seconds(30),
    );

    props.twilioCredentialsSecret.grantRead(onEventHandler);

    const provider = new cr.Provider(this, "SinkProvider", {
      onEventHandler,
    });

    this.sinkResource = new cdk.CustomResource(this, "SinkResource", {
      serviceToken: provider.serviceToken,
      properties: {
        TwilioCredentialsSecretArn: this.credentialsSecretArn,
        Description: props.description,
        SinkType: props.sinkType,
        SinkConfiguration: props.sinkConfiguration,
      },
    });

    this.sinkSid = this.sinkResource.getAttString("SinkSid");
    this.status = this.sinkResource.getAttString("Status");
  }

  /**
   * Add a subscription to this sink.
   *
   * Creates a Twilio Event Streams Subscription linked to this sink.
   * The subscription Lambda and Provider are shared across all subscriptions
   * on the same sink.
   *
   * @returns The Twilio Subscription SID (DFxxxx) as a token string
   */
  public addSubscription(id: string, options: AddSubscriptionOptions): string {
    if (!this.subscriptionProvider) {
      const handler = handlerFunction(
        this,
        "SubscriptionHandler",
        "subscription",
        options.timeout ?? cdk.Duration.minutes(2),
      );

      this.props.twilioCredentialsSecret.grantRead(handler);

      this.subscriptionProvider = new cr.Provider(this, "SubscriptionProvider", {
        onEventHandler: handler,
      });
    }

    const resource = new cdk.CustomResource(this, `Sub${id}`, {
      serviceToken: this.subscriptionProvider.serviceToken,
      properties: {
        TwilioCredentialsSecretArn: this.credentialsSecretArn,
        Description: options.description,
        SinkSid: this.sinkSid,
        Types: options.eventTypes,
      },
    });

    resource.node.addDependency(this.sinkResource);

    return resource.getAttString("SubscriptionSid");
  }
}
