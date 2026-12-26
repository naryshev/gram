declare module "ts-mls-ratchet" {
  import type { Decoder, RatchetTree } from "ts-mls";
  export const ratchetTreeDecoder: Decoder<RatchetTree>;
}
