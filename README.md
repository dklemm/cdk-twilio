# cdk-twilio

AWS CDK constructs that create Twilio resources as CloudFormation custom resources:

- TaskRouter: `TwilioTaskRouterWorkspace`, `TwilioTaskRouterActivity`, `TwilioTaskRouterTaskQueue`,
  `TwilioTaskRouterWorkflow`
- Event Streams: `TwilioEventStreamsSink` and its subscriptions
- Data Destinations: `TwilioDataDestination`

Your Twilio set-up then lives in the same stack as the AWS resources it talks to. A workflow can route to a queue
created in the same deploy, and a sink can point at a Kinesis stream created a few lines earlier.

This is a community package, not made or supported by Twilio.

## Install

```sh
npm install @dklemm/cdk-twilio
```

It needs `aws-cdk-lib` 2.224 or later (the first with `NODEJS_24_X`) and `constructs` 10.

## Credentials

Every construct reads Twilio credentials from a Secrets Manager secret you pass in. The secret is a JSON object:

```json
{
  "TWILIO_ACCOUNT_SID": "AC…",
  "TWILIO_API_KEY": "SK…",
  "TWILIO_API_SECRET": "…",
  "TWILIO_AUTH_TOKEN": "…"
}
```

- **us1:** `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` are enough.
- **ie1 and au1:** they need an API key created in that region (`TWILIO_API_KEY`, `TWILIO_API_SECRET`). Regional
  hosts reject the account's auth token.
- **Both:** when the secret has an API key, the TaskRouter and Data Destination constructs use it.
- **Event Streams:** it always uses the account SID and auth token.

## A TaskRouter workspace

```ts
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { TwilioTaskRouterWorkspace } from "@dklemm/cdk-twilio";

const secret = secretsmanager.Secret.fromSecretNameV2(this, "Twilio", "twilio/ie1-credentials");

const workspace = new TwilioTaskRouterWorkspace(this, "Workspace", {
  twilioCredentialsSecret: secret,
  region: "ie1",
  edge: "dublin",
  friendlyName: "Support",
  prioritizeQueueOrder: "FIFO",
});

const wrapUp = workspace.addActivity("WrapUp", { friendlyName: "Wrap-Up" });

const support = workspace.addTaskQueue("SupportQueue", {
  friendlyName: "Support",
  targetWorkers: '"support" IN skills',
  assignmentActivitySid: wrapUp.activitySid,
});

workspace.addWorkflow("Inbound", {
  friendlyName: "Inbound",
  configuration: {
    task_routing: { default_filter: { queue: support.taskQueueSid } },
  },
});
```

`addActivity`, `addTaskQueue` and `addWorkflow` pass on the workspace's secret, region, edge and SID. They return the
same constructs you can create yourself (`TwilioTaskRouterActivity` and the others), and create them beside the
workspace, not inside it. So a stack that already creates them directly can move to these methods without changing any
logical id, and each id must be unique in the scope the workspace is in.

TaskRouter runs in `us1` (no edge), `ie1` (edge `dublin`) and `au1` (edge `sydney`). Created directly, every construct
in one workspace must use the workspace's region and edge.

The workflow's `configuration` is the object form of
[Twilio's workflow configuration](https://www.twilio.com/docs/taskrouter/workflow-configuration). It is sent to Twilio as
JSON, with queue SIDs filled in at deploy time.

A new workspace comes with Twilio's default activities, such as Offline and Available, so create only the ones you
add. The workspace exposes `defaultActivitySid` and `timeoutActivitySid` for two of Twilio's.

## Event Streams

```ts
import { TwilioEventStreamsSink } from "@dklemm/cdk-twilio";

const sink = new TwilioEventStreamsSink(this, "Sink", {
  twilioCredentialsSecret: secret,
  description: "Twilio events to Kinesis",
  sinkType: "kinesis",
  sinkConfiguration: { arn: stream.streamArn, role_arn: role.roleArn, external_id: externalId },
});

sink.addSubscription("TaskRouter", {
  description: "Reservations",
  eventTypes: [
    { type: "com.twilio.taskrouter.reservation.created" },
    { type: "com.twilio.taskrouter.reservation.accepted" },
  ],
});
```

Webhook and Segment sinks work too: `sinkType: "webhook"` with `{ destination, method }`, or `sinkType: "segment"`
with `{ write_key }`. The role for a Kinesis sink must trust Twilio's AWS account with your external ID. See
[Twilio's Kinesis guide](https://www.twilio.com/docs/events/sinks/kinesis).

## Data Destinations (experimental)

Data Destinations is in private beta at Twilio, and your account must be enrolled. Its API can change without notice,
so `TwilioDataDestination` may change in any release of this package, including a patch release. In regions without
Event Streams, such as ie1, it is how Voice Insights events reach you.

```ts
import { TwilioDataDestination } from "@dklemm/cdk-twilio";

new TwilioDataDestination(this, "Insights", {
  twilioCredentialsSecret: secret,
  region: "ie1",
  edge: "dublin",
  name: "ie1 Voice Insights to Kinesis",
  destinationType: "amazon-kinesis",
  config: {
    arn: stream.streamArn,
    credentials: { credentialType: "AWS_IAM", roleArn: role.roleArn, externalId },
  },
  eventTypes: [{ eventType: "com.twilio.voice.insights.call-event.gateway", schemaVersion: 3 }],
});
```

Outside us1, `edge` is required, because it is part of the API host (`destinations.dublin.ie1.twilio.com`).

## What an update does

Some Twilio fields can't be changed after creation. Changing one makes a new Twilio resource with a new SID, and
CloudFormation then deletes the old one.

| Construct           | Replaced when you change        | Everything else      |
| ------------------- | ------------------------------- | -------------------- |
| Workspace           | `region`, `template`            | updated in place     |
| Activity            | `available`, `workspaceSid`     | updated in place     |
| TaskQueue, Workflow | `workspaceSid`                  | updated in place     |
| Sink                | `sinkType`, `sinkConfiguration` | updated in place     |
| Subscription        | the sink                        | updated in place     |
| Data Destination    | anything except `eventTypes`    | event types in place |

For a moment during a replacement, the old and the new resource both exist. A replaced sink or destination can deliver
some events twice, with the same event id.

Four more things to know:

- **Renaming a construct.** Changing its id or moving it to another parent changes its logical id. CloudFormation then
  treats it as a new resource.
- **Removing it from the stack, or deleting the stack.** This deletes the Twilio resource. A deleted workspace takes its
  workers, tasks and history with it. Protect the stack with `terminationProtection: true` if that would hurt.
- **Removing an optional setting.** It keeps its value in Twilio. Deleting `eventCallbackUrl` from a workspace, for
  example, leaves Twilio calling the old URL. Set the value you want instead.
- **A rollback after a replacement.** If a deploy replaces a resource and a later change in the same deploy fails,
  CloudFormation's rollback can make a third resource instead of returning to the original, which is then left
  outside the stack. Deploy a replacement on its own.

Sink and Data Destination configuration is stored in plain text in the CloudFormation template and in the custom
resource's logs. Don't put a secret, such as a Segment write key or a webhook URL with a token, in it if people who
can read those shouldn't see it.

## How it works

Each construct is a CloudFormation custom resource. Its Lambda calls the Twilio API, through the Twilio Node.js SDK, or
over HTTPS for Data Destinations. A CDK `Provider` runs it.

All the Lambdas share one prebuilt bundle, shipped in this package, so your app doesn't need esbuild or Docker. Each
construct still adds two Lambdas to your stack, its handler and the provider's, and a sink with subscriptions adds four.
Each Lambda can read only the secret you give its construct. Twilio's rate limit errors (429) are retried with backoff.

The handlers run on Node.js 24. The bundle includes the Twilio SDK and its dependencies, whose licenses are in
`assets/handlers/THIRD-PARTY-LICENSES.txt`.

## Development

```sh
npm install
npm test          # bundles the handlers, then runs the tests
npm run build     # lib/ and assets/, as published
```

Releases: see [RELEASING.md](RELEASING.md).

## License

MIT
