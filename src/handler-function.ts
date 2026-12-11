import * as path from "path";
import { Construct } from "constructs";
import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";

// Built by scripts/bundle.mjs. Every function gets the same bundle, so CDK
// uploads it once.
const bundle = path.join(__dirname, "..", "assets", "handlers");

/** A Lambda running one of the bundled custom resource handlers. */
export function handlerFunction(
  scope: Construct,
  id: string,
  handler: string,
  timeout: cdk.Duration,
): lambda.Function {
  return new lambda.Function(scope, id, {
    code: lambda.Code.fromAsset(bundle),
    handler: `index.${handler}`,
    runtime: lambda.Runtime.NODEJS_22_X,
    timeout,
  });
}
