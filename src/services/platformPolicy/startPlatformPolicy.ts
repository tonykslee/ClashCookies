import { usePlatformPolicy } from "./activePolicy";
import { platformFeaturePolicy, type PlatformFeaturePolicy } from "./PlatformFeaturePolicy";

/**
 * Purpose: read the policy once before anything is served or registered, then keep it current. A failed first read
 * leaves every non-core feature refused until a later read succeeds. Returns the stop function.
 */
export async function startPlatformPolicy(policy: PlatformFeaturePolicy = platformFeaturePolicy): Promise<() => void> {
  await policy.refresh();
  usePlatformPolicy(policy);
  return policy.start();
}
