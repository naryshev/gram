import { MlsPolicyError } from "../src/lib/mls-chat.js";
import {
  accountsFromState,
  accountsFromWelcomeBody,
  createMlsEngine,
  decodeKeyPackageBytes,
  devicesInState,
  frameWelcomeForTopic,
  leafIndicesForDevices,
  peekPrivateMessageEpoch,
  peerAccountFromState,
  sameGroupId,
} from "../src/lib/mls-chat.js";
import { defineMlsCharacterizationTests } from "./mls-characterization-suite.js";

defineMlsCharacterizationTests({
  createEngine: createMlsEngine,
  decodeKeyPackageBytes,
  frameWelcomeForTopic,
  peekPrivateMessageEpoch,
  accountsFromWelcomeBody,
  accountsFromState,
  devicesInState,
  leafIndicesForDevices,
  sameGroupId,
  peerAccountFromState,
  isPolicyError: (error) => error instanceof MlsPolicyError,
});
