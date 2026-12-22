/// <reference types="vite/client" />
declare const REACT_APP_DEPLOY_ENV: string
declare const LATEST_COMMIT_HASH: string

interface ImportMetaEnv {
  readonly VITE_NIMI_MODE?: string
  readonly VITE_NIMI_CARRIER?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
