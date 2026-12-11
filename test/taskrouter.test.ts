import { beforeEach, expect, test, vi } from "vitest";
import { handler as activity } from "../handlers/taskrouter-activity";
import { handler as taskQueue } from "../handlers/taskrouter-taskqueue";
import { handler as workspace } from "../handlers/taskrouter-workspace";

// A stand-in for the Twilio SDK's TaskRouter client: `workspaces.create`,
// `workspaces(sid).update()`, and a workspace's activities and task queues.
const twilio = vi.hoisted(() => {
  const fakeList = () => {
    const update = vi.fn();
    const remove = vi.fn();
    return Object.assign(
      vi.fn(() => ({ update, remove })),
      { create: vi.fn(), update, remove },
    );
  };
  const activities = fakeList();
  const taskQueues = fakeList();
  const update = vi.fn();
  const remove = vi.fn();
  const workspaces = Object.assign(
    vi.fn(() => ({ update, remove, activities, taskQueues })),
    { create: vi.fn() },
  );
  return {
    workspaces,
    update,
    remove,
    activities,
    taskQueues,
    Twilio: vi.fn(() => ({ taskrouter: { v1: { workspaces } } })),
  };
});
const secret = vi.hoisted(() => ({
  value: JSON.stringify({
    TWILIO_ACCOUNT_SID: "AC1",
    TWILIO_API_KEY: "SK1",
    TWILIO_API_SECRET: "s3cret",
  }),
}));
vi.mock("twilio", () => ({ default: twilio.Twilio }));
vi.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: class {
    send = async () => ({ SecretString: secret.value });
  },
  GetSecretValueCommand: class {},
}));

const madeWorkspace = (sid: string) => ({
  sid,
  defaultActivitySid: "WA1",
  timeoutActivitySid: "WA2",
  friendlyName: "Support",
});
const lane = { TwilioCredentialsSecretArn: "arn:secret", Region: "ie1", Edge: "dublin" };
const props = { ...lane, FriendlyName: "Support", MultiTaskEnabled: "false" };

beforeEach(() => {
  vi.clearAllMocks();
  secret.value = JSON.stringify({
    TWILIO_ACCOUNT_SID: "AC1",
    TWILIO_API_KEY: "SK1",
    TWILIO_API_SECRET: "s3cret",
  });
});

test("create signs in with the region's API key and makes the workspace there", async () => {
  twilio.workspaces.create.mockResolvedValue(madeWorkspace("WS1"));

  const result = await workspace({
    RequestType: "Create",
    PhysicalResourceId: "",
    ResourceProperties: props,
  });

  expect(twilio.Twilio).toHaveBeenCalledWith("SK1", "s3cret", {
    accountSid: "AC1",
    region: "ie1",
    edge: "dublin",
    autoRetry: true,
  });
  // CloudFormation passes booleans as strings.
  expect(twilio.workspaces.create).toHaveBeenCalledWith(
    expect.objectContaining({ friendlyName: "Support", multiTaskEnabled: false }),
  );
  expect(result).toMatchObject({
    PhysicalResourceId: "WS1",
    Data: { WorkspaceSid: "WS1", DefaultActivitySid: "WA1" },
  });
});

test("us1 is passed to the SDK as no region", async () => {
  twilio.workspaces.create.mockResolvedValue(madeWorkspace("WS1"));
  await workspace({
    RequestType: "Create",
    PhysicalResourceId: "",
    ResourceProperties: { ...props, Region: "us1", Edge: undefined },
  });
  expect(twilio.Twilio).toHaveBeenCalledWith("SK1", "s3cret", {
    accountSid: "AC1",
    region: undefined,
    edge: undefined,
    autoRetry: true,
  });
});

test("a secret that isn't JSON fails without quoting it", async () => {
  secret.value = "abcdef0123456789";
  const failure = workspace({
    RequestType: "Create",
    PhysicalResourceId: "",
    ResourceProperties: props,
  });
  await expect(failure).rejects.toThrow("Secret arn:secret is not a JSON object");
  await expect(failure).rejects.not.toThrow("abcdef");
});

test("a new name updates the workspace in place", async () => {
  twilio.update.mockResolvedValue(madeWorkspace("WS1"));

  const result = await workspace({
    RequestType: "Update",
    PhysicalResourceId: "WS1",
    ResourceProperties: { ...props, FriendlyName: "Sales" },
    OldResourceProperties: props,
  });

  expect(twilio.workspaces).toHaveBeenCalledWith("WS1");
  expect(twilio.update).toHaveBeenCalledWith(expect.objectContaining({ friendlyName: "Sales" }));
  expect(twilio.workspaces.create).not.toHaveBeenCalled();
  expect(result.PhysicalResourceId).toBe("WS1");
});

test("a new region makes a new workspace, leaving the old for CloudFormation to delete", async () => {
  twilio.workspaces.create.mockResolvedValue(madeWorkspace("WS2"));

  const result = await workspace({
    RequestType: "Update",
    PhysicalResourceId: "WS1",
    ResourceProperties: { ...props, Region: "au1", Edge: "sydney" },
    OldResourceProperties: props,
  });

  expect(result.PhysicalResourceId).toBe("WS2");
  expect(twilio.update).not.toHaveBeenCalled();
  expect(twilio.remove).not.toHaveBeenCalled();
});

test("writing out the default region or template keeps the workspace", async () => {
  twilio.update.mockResolvedValue(madeWorkspace("WS1"));
  const unset = { ...props, Region: undefined, Edge: undefined };

  for (const written of [{ Region: "us1" }, { Template: "NONE" }]) {
    const result = await workspace({
      RequestType: "Update",
      PhysicalResourceId: "WS1",
      ResourceProperties: { ...unset, ...written },
      OldResourceProperties: unset,
    });
    expect(result.PhysicalResourceId).toBe("WS1");
  }
  expect(twilio.workspaces.create).not.toHaveBeenCalled();
});

test("delete takes a 404 as already gone", async () => {
  twilio.remove.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
  await expect(
    workspace({ RequestType: "Delete", PhysicalResourceId: "WS1", ResourceProperties: props }),
  ).resolves.toEqual({});
});

test("an activity's available flag replaces it only when the value really changes", async () => {
  const activityProps = { ...lane, WorkspaceSid: "WS1", FriendlyName: "Wrap-Up" };
  twilio.activities.update.mockResolvedValue({ sid: "WA9", friendlyName: "Wrap-Up" });
  twilio.activities.create.mockResolvedValue({ sid: "WA10", friendlyName: "Wrap-Up" });

  // Not set and "false" are the same thing.
  const kept = await activity({
    RequestType: "Update",
    PhysicalResourceId: "WA9",
    ResourceProperties: activityProps,
    OldResourceProperties: { ...activityProps, Available: "false" },
  });
  expect(kept.PhysicalResourceId).toBe("WA9");

  const replaced = await activity({
    RequestType: "Update",
    PhysicalResourceId: "WA9",
    ResourceProperties: { ...activityProps, Available: "true" },
    OldResourceProperties: activityProps,
  });
  expect(replaced.PhysicalResourceId).toBe("WA10");
});

test("an empty targetWorkers reaches Twilio, so tasks wait in the queue", async () => {
  twilio.taskQueues.create.mockResolvedValue({ sid: "WQ1", friendlyName: "Holding" });

  await taskQueue({
    RequestType: "Create",
    PhysicalResourceId: "",
    ResourceProperties: {
      ...lane,
      WorkspaceSid: "WS1",
      FriendlyName: "Holding",
      TargetWorkers: "",
    },
  });

  expect(twilio.taskQueues.create).toHaveBeenCalledWith(
    expect.objectContaining({ targetWorkers: "" }),
  );
});
