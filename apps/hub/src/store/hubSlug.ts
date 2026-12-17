import * as Hex from "effect/encoding/Hex";

import { sha256Utf8 } from "./schema.ts";

export { hubSlugFromHostName as slugFromHostName } from "@t3tools/shared/hubSlug";

/** For a link with no host request (a client link challenge) or with an unusable host name. */
export const fallbackHubSlug = (environmentId: string) =>
  `env-${Hex.encode(sha256Utf8(environmentId)).slice(0, 8)}`;
