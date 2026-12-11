import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { expect, test } from "vitest";
import {
  TwilioDataDestination,
  TwilioTaskRouterActivity,
  TwilioTaskRouterTaskQueue,
  TwilioTaskRouterWorkflow,
  TwilioTaskRouterWorkspace,
} from "../src";
import { exampleStack } from "./stack";

const template = Template.fromStack(exampleStack());
const resources = template.toJSON().Resources as Record<string, { Type: string; Properties: any }>;
const handlers = Object.values(resources).filter(
  (r) => r.Type === "AWS::Lambda::Function" && r.Properties.Handler.startsWith("index."),
);

test("every handler runs on Node.js 22 from the one bundle", () => {
  expect(handlers.map((h) => h.Properties.Handler).sort()).toEqual([
    "index.activity",
    "index.dataDestination",
    "index.sink",
    "index.subscription",
    "index.taskQueue",
    "index.workflow",
    "index.workspace",
  ]);
  expect(new Set(handlers.map((h) => h.Properties.Runtime))).toEqual(new Set(["nodejs22.x"]));
  expect(new Set(handlers.map((h) => JSON.stringify(h.Properties.Code)))).toHaveProperty("size", 1);
});

test("each handler can read the credentials secret", () => {
  const policies = Object.values(resources).filter((r) => r.Type === "AWS::IAM::Policy");
  const readers = policies.filter((p) =>
    JSON.stringify(p.Properties.PolicyDocument).includes("secretsmanager:GetSecretValue"),
  );
  expect(readers).toHaveLength(handlers.length);
});

// Renaming a construct's children changes these ids, and CloudFormation then
// deletes the Twilio resource and makes a new one with a new SID.
test("custom resources keep their logical ids", () => {
  const ids = Object.entries(resources)
    .filter(([, r]) => r.Type === "AWS::CloudFormation::CustomResource")
    .map(([id]) => id.slice(0, -8));
  expect(ids.sort()).toEqual([
    "Insights",
    "QueueTaskQueueResource",
    "SinkSinkResource",
    "SinkSubCalls",
    "WorkflowWorkflowResource",
    "WorkspaceWorkspaceResource",
    "WrapUpActivityResource",
  ]);
});

test("TaskRouter resources pass their region, edge and parent workspace", () => {
  template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
    Region: "ie1",
    Edge: "dublin",
    FriendlyName: "Support",
    PrioritizeQueueOrder: "FIFO",
  });
  template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
    FriendlyName: "Everyone",
    WorkspaceSid: {
      "Fn::GetAtt": [Match.stringLikeRegexp("^WorkspaceWorkspaceResource"), "WorkspaceSid"],
    },
    AssignmentActivitySid: {
      "Fn::GetAtt": [Match.stringLikeRegexp("^WrapUpActivityResource"), "ActivitySid"],
    },
  });
});

test("a workflow's configuration is JSON with the queue SIDs filled in at deploy time", () => {
  const workflow = Object.values(resources).find((r) => r.Properties?.FriendlyName === "Inbound")!;
  const [, parts] = workflow.Properties.Configuration["Fn::Join"];
  expect(parts[0]).toBe('{"task_routing":{"default_filter":{"queue":"');
  expect(parts[1]).toEqual({
    "Fn::GetAtt": [expect.stringMatching(/^QueueTaskQueueResource/), "TaskQueueSid"],
  });
  expect(workflow.Properties.TaskReservationTimeout).toBe(30);
});

test("a subscription waits for its sink", () => {
  template.hasResource("AWS::CloudFormation::CustomResource", {
    Properties: Match.objectLike({ Description: "Call status", SinkSid: Match.anyValue() }),
    DependsOn: Match.arrayWith([Match.stringLikeRegexp("^SinkSinkResource")]),
  });
});

test("a data destination calls its region's host", () => {
  template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
    Host: "destinations.dublin.ie1.twilio.com",
    EventTypes: [{ eventType: "com.twilio.voice.insights.call-event.gateway", schemaVersion: 3 }],
  });
});

test("a data destination outside us1 needs an edge", () => {
  const stack = new cdk.Stack();
  const secret = secretsmanager.Secret.fromSecretNameV2(stack, "S", "twilio");
  const props = {
    twilioCredentialsSecret: secret,
    name: "n",
    destinationType: "amazon-kinesis",
    config: {},
    eventTypes: [],
  };

  expect(() => new TwilioDataDestination(stack, "Ie1", { ...props, region: "ie1" })).toThrow(
    "needs an edge",
  );
  new TwilioDataDestination(stack, "Us1", { ...props, region: "us1" });
  Template.fromStack(stack).hasResourceProperties("AWS::CloudFormation::CustomResource", {
    Host: "destinations.twilio.com",
  });
});

// A stack that moves to the add… methods must keep every logical id and
// property, or CloudFormation would replace its live Twilio resources.
test("a workspace's add methods make the same template as constructing directly", () => {
  const build = (useMethods: boolean) => {
    const stack = new cdk.Stack(new cdk.App(), "Lane");
    const secret = secretsmanager.Secret.fromSecretNameV2(stack, "S", "twilio");
    const lane = { twilioCredentialsSecret: secret, region: "ie1" as const, edge: "dublin" };
    const workspace = new TwilioTaskRouterWorkspace(stack, "CallCenter", {
      ...lane,
      friendlyName: "Call Center",
    });
    const shared = { ...lane, workspaceSid: workspace.workspaceSid };
    const activity = { friendlyName: "Wrap-Up", available: false };
    const queue = { friendlyName: "Support", targetWorkers: "1==1" };

    const wrapUp = useMethods
      ? workspace.addActivity("WrapUp", activity)
      : new TwilioTaskRouterActivity(stack, "WrapUp", { ...shared, ...activity });
    const support = useMethods
      ? workspace.addTaskQueue("Support", { ...queue, assignmentActivitySid: wrapUp.activitySid })
      : new TwilioTaskRouterTaskQueue(stack, "Support", {
          ...shared,
          ...queue,
          assignmentActivitySid: wrapUp.activitySid,
        });
    const workflow = {
      friendlyName: "Inbound",
      configuration: { task_routing: { default_filter: { queue: support.taskQueueSid } } },
    };
    if (useMethods) workspace.addWorkflow("Inbound", workflow);
    else new TwilioTaskRouterWorkflow(stack, "Inbound", { ...shared, ...workflow });
    return Template.fromStack(stack).toJSON();
  };

  expect(build(true)).toEqual(build(false));
  expect(
    Object.keys(build(true).Resources).filter((id) => id.startsWith("WrapUpActivityResource")),
  ).toHaveLength(1);
});
