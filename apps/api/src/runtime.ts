import type { ApiConfig } from "./config.js";
import type { Database } from "./db/client.js";
import { relayState } from "./db/schema.js";
import { MemoryBlobStore, type BlobStore } from "./blobs/store.js";
import { S3BlobStore } from "./blobs/s3.js";
import { FakeHcsRelay } from "./relay/fake.js";
import { HederaHcsRelay } from "./relay/hedera.js";
import type { HcsRelay } from "./relay/types.js";
import { WsHub } from "./ws/hub.js";
import { eq } from "drizzle-orm";
import { ExploreIndexer } from "./explore/indexer.js";
import { HttpMirrorFetcher, type MirrorFetcher } from "./explore/mirror.js";

export interface ApiRuntime {
  relay: HcsRelay;
  blobs: BlobStore;
  hub: WsHub;
  directoryTopic: string;
  fakeRelay: FakeHcsRelay | null;
  mirror: MirrorFetcher;
  indexer: ExploreIndexer;
}

export async function createRuntime(
  config: ApiConfig,
  db: Database,
  overrides?: { mirror?: MirrorFetcher },
): Promise<ApiRuntime> {
  const fakeRelay = config.hcs.live ? null : new FakeHcsRelay();
  const relay: HcsRelay = fakeRelay
    ? fakeRelay
    : new HederaHcsRelay(
        config.hcs.operatorId ?? "",
        config.hcs.operatorKey ?? "",
        config.hcs.mirrorUrl,
      );
  const blobs: BlobStore = config.blobStore === "s3" ? new S3BlobStore(config.s3) : new MemoryBlobStore();
  const directoryTopic = await resolveDirectoryTopic(config, db, relay);
  const mirror = overrides?.mirror ?? new HttpMirrorFetcher(config.hcs.mirrorUrl);
  const indexer = new ExploreIndexer({
    db,
    mirror,
    intervalMs: config.exploreIndexerIntervalMs,
  });
  return { relay, blobs, hub: new WsHub(), directoryTopic, fakeRelay, mirror, indexer };
}

async function resolveDirectoryTopic(
  config: ApiConfig,
  db: Database,
  relay: HcsRelay,
): Promise<string> {
  if (config.directoryTopic) return config.directoryTopic;
  if (!config.hcs.live) {
    return relay.createTopic({ memo: "gram/1 dir", submitKey: false, adminKey: true });
  }
  const existing = await db
    .select()
    .from(relayState)
    .where(eq(relayState.key, "directory_topic"))
    .limit(1);
  if (existing[0]) return existing[0].value;
  const topicId = await relay.createTopic({ memo: "gram/1 dir", submitKey: false, adminKey: true });
  await db
    .insert(relayState)
    .values({ key: "directory_topic", value: topicId })
    .onConflictDoUpdate({ target: relayState.key, set: { value: topicId } });
  return topicId;
}
