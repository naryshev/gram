/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_REOWN_PROJECT_ID?: string;
  readonly VITE_GRAM_DIRECTORY_TOPIC?: string;
  readonly VITE_GRAM_BLOB_ENDPOINT?: string;
  readonly VITE_GRAM_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
