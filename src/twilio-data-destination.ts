import { Construct } from "constructs";
import * as cdk from "aws-cdk-lib";
import * as cr from "aws-cdk-lib/custom-resources";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { handlerFunction } from "./handler-function";
import type { TwilioRegion } from "./twilio-taskrouter-workspace";

export interface DataDestinationEventType {
  /** @example "com.twilio.voice.insights.call-event.gateway" */
  readonly eventType: string;
  /** Required by the API; the latest is in the Events API's `/v1/Schemas/{id}`. */
  readonly schemaVersion: number;
}

/** @experimental Data Destinations is a Twilio private beta. */
export interface TwilioDataDestinationProps {
  /**
   * Twilio credentials: the region's API key (TWILIO_API_KEY, TWILIO_API_SECRET),
   * or for us1 TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.
   */
  readonly twilioCredentialsSecret: secretsmanager.ISecret;
  readonly region: TwilioRegion;
  /** The edge of a non-us1 region's host, e.g. `dublin` for ie1. */
  readonly edge?: string;
  /** The destination's name, also the subscription's description. Up to 128 characters. */
  readonly name: string;
  /** A type from `/v1/Catalog/DestinationTypes`, e.g. `amazon-kinesis`. */
  readonly destinationType: string;
  /**
   * The destination's config; its shape depends on the type. It is stored in
   * plain text in the CloudFormation template and the custom resource's logs.
   * CloudFormation turns numbers and booleans in it into strings.
   */
  readonly config: Record<string, unknown>;
  readonly eventTypes: DataDestinationEventType[];
}

/**
 * A Twilio Data Destination with one Subscription. Changing anything but the
 * event types replaces both.
 *
 * Data Destinations is a Twilio private beta that your account must be
 * enrolled in. Its API can change, so this construct may change in any
 * release, including a patch release.
 *
 * @experimental
 * @example
 * new TwilioDataDestination(this, 'Insights', {
 *   twilioCredentialsSecret: secret,
 *   region: 'ie1',
 *   edge: 'dublin',
 *   name: 'ie1 Voice Insights to Kinesis',
 *   destinationType: 'amazon-kinesis',
 *   config: { arn, credentials: { credentialType: 'AWS_IAM', roleArn, externalId } },
 *   eventTypes: [{ eventType: 'com.twilio.voice.insights.call-event.gateway', schemaVersion: 3 }],
 * });
 */
export class TwilioDataDestination extends Construct {
  public readonly destinationId: string;
  public readonly subscriptionId: string;

  constructor(scope: Construct, id: string, props: TwilioDataDestinationProps) {
    super(scope, id);

    if (props.region !== "us1" && !props.edge) {
      throw new Error(`Region ${props.region} needs an edge for its Data Destinations host`);
    }
    const host =
      props.region === "us1"
        ? "destinations.twilio.com"
        : `destinations.${props.edge}.${props.region}.twilio.com`;

    // Creates and event-type changes are operations to poll; the handler polls
    // until shortly before this timeout.
    const onEventHandler = handlerFunction(
      this,
      "Handler",
      "dataDestination",
      cdk.Duration.minutes(3),
    );
    props.twilioCredentialsSecret.grantRead(onEventHandler);

    const provider = new cr.Provider(this, "Provider", { onEventHandler });

    const resource = new cdk.CustomResource(this, "Resource", {
      serviceToken: provider.serviceToken,
      properties: {
        TwilioCredentialsSecretArn: props.twilioCredentialsSecret.secretArn,
        Host: host,
        Name: props.name,
        DestinationType: props.destinationType,
        Config: props.config,
        EventTypes: props.eventTypes,
      },
    });

    this.destinationId = resource.getAttString("DestinationId");
    this.subscriptionId = resource.getAttString("SubscriptionId");
  }
}
