import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import Twilio from "twilio";

const smClient = new SecretsManagerClient({});

/** The credentials secret's JSON object. */
export async function readSecret(secretArn: string): Promise<Record<string, string>> {
  const resp = await smClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
  let secret: unknown;
  try {
    secret = JSON.parse(resp.SecretString ?? "");
  } catch {
    // JSON.parse's message quotes the start of its input, which here is the
    // secret, and CloudFormation shows the message in the stack's events.
  }
  if (typeof secret !== "object" || secret === null) {
    throw new Error(`Secret ${secretArn} is not a JSON object`);
  }
  return secret as Record<string, string>;
}

/**
 * A Twilio client for a regional API such as TaskRouter. Regional hosts (ie1,
 * au1) reject the account's auth token and need an API key made in that
 * region, so a key in the secret is preferred. Retries 429s with backoff, as a
 * stack can create many resources at once.
 */
export async function regionalClient(secretArn: string, region?: string, edge?: string) {
  const secret = await readSecret(secretArn);
  const options = {
    // us1 is Twilio's default and has no regional host (taskrouter.us1.twilio.com
    // doesn't resolve), so it must be passed to the SDK as no region.
    region: region && region !== "us1" ? region : undefined,
    edge: edge || undefined,
    autoRetry: true,
  };
  if (secret.TWILIO_API_KEY && secret.TWILIO_API_SECRET) {
    return Twilio(secret.TWILIO_API_KEY, secret.TWILIO_API_SECRET, {
      ...options,
      accountSid: secret.TWILIO_ACCOUNT_SID,
    });
  }
  return Twilio(secret.TWILIO_ACCOUNT_SID, secret.TWILIO_AUTH_TOKEN, options);
}

/** A Twilio client for Event Streams, which takes the account SID and auth token. */
export async function accountClient(secretArn: string) {
  const secret = await readSecret(secretArn);
  return Twilio(secret.TWILIO_ACCOUNT_SID, secret.TWILIO_AUTH_TOKEN, { autoRetry: true });
}
