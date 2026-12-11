import { expect, test, vi } from "vitest";
import { handler } from "../handlers/event-streams-subscription";

const twilio = vi.hoisted(() => {
  const subscriptions = { create: vi.fn() };
  return { subscriptions, Twilio: vi.fn(() => ({ events: { v1: { subscriptions } } })) };
});
vi.mock("twilio", () => ({ default: twilio.Twilio }));
vi.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: class {
    send = async () => ({
      SecretString: JSON.stringify({ TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "t0ken" }),
    });
  },
  GetSecretValueCommand: class {},
}));

test("a subscription is created with schema versions as numbers", async () => {
  twilio.subscriptions.create.mockResolvedValue({ sid: "DF1" });

  await handler({
    RequestType: "Create",
    PhysicalResourceId: "",
    // As CloudFormation passes them: numbers become strings.
    ResourceProperties: {
      TwilioCredentialsSecretArn: "arn:secret",
      Description: "Calls",
      SinkSid: "DG1",
      Types: [
        { type: "com.twilio.voice.status-callback.call.completed", schema_version: "2" },
        { type: "com.twilio.taskrouter.task.created" },
      ],
    },
  });

  expect(twilio.Twilio).toHaveBeenCalledWith("AC1", "t0ken", { autoRetry: true });
  expect(twilio.subscriptions.create).toHaveBeenCalledWith({
    description: "Calls",
    sinkSid: "DG1",
    types: [
      { type: "com.twilio.voice.status-callback.call.completed", schema_version: 2 },
      { type: "com.twilio.taskrouter.task.created" },
    ],
  });
});
