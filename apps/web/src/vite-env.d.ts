/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_REOWN_PROJECT_ID?: string;
  readonly VITE_GRAM_DIRECTORY_TOPIC?: string;
  readonly VITE_GRAM_BLOB_ENDPOINT?: string;
  readonly VITE_GRAM_API_URL?: string;
  readonly VITE_GRAM_VERIFY?: string;
  readonly VITE_GRAM_EMBED_DEV_ORIGINS?: string;
  readonly GRAM_EMBED_DEV_ORIGINS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
