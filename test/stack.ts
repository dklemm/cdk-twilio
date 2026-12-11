import * as cdk from "aws-cdk-lib";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import {
  TwilioDataDestination,
  TwilioEventStreamsSink,
  TwilioTaskRouterActivity,
  TwilioTaskRouterTaskQueue,
  TwilioTaskRouterWorkflow,
  TwilioTaskRouterWorkspace,
} from "../src";

/** One of every construct, wired together as a call centre would be. */
export function exampleStack() {
  const stack = new cdk.Stack(new cdk.App(), "Example", {
    env: { account: "123456789012", region: "eu-west-1" },
  });
  const secret = secretsmanager.Secret.fromSecretNameV2(stack, "Credentials", "twilio/ie1");
  const lane = { twilioCredentialsSecret: secret, region: "ie1" as const, edge: "dublin" };

  const workspace = new TwilioTaskRouterWorkspace(stack, "Workspace", {
    ...lane,
    friendlyName: "Support",
    prioritizeQueueOrder: "FIFO",
  });
  const wrapUp = new TwilioTaskRouterActivity(stack, "WrapUp", {
    ...lane,
    workspaceSid: workspace.workspaceSid,
    friendlyName: "Wrap-Up",
  });
  const queue = new TwilioTaskRouterTaskQueue(stack, "Queue", {
    ...lane,
    workspaceSid: workspace.workspaceSid,
    friendlyName: "Everyone",
    assignmentActivitySid: wrapUp.activitySid,
  });
  new TwilioTaskRouterWorkflow(stack, "Workflow", {
    ...lane,
    workspaceSid: workspace.workspaceSid,
    friendlyName: "Inbound",
    configuration: { task_routing: { default_filter: { queue: queue.taskQueueSid } } },
    taskReservationTimeout: 30,
  });

  const sink = new TwilioEventStreamsSink(stack, "Sink", {
    twilioCredentialsSecret: secret,
    description: "Events to a webhook",
    sinkType: "webhook",
    sinkConfiguration: { destination: "https://example.com/events", method: "POST" },
  });
  sink.addSubscription("Calls", {
    description: "Call status",
    eventTypes: [{ type: "com.twilio.voice.status-callback.call.completed" }],
  });

  new TwilioDataDestination(stack, "Insights", {
    ...lane,
    name: "ie1 Voice Insights to Kinesis",
    destinationType: "amazon-kinesis",
    config: { arn: "arn:aws:kinesis:eu-west-1:123456789012:stream/events" },
    eventTypes: [{ eventType: "com.twilio.voice.insights.call-event.gateway", schemaVersion: 3 }],
  });

  return stack;
}
