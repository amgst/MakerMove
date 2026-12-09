/// <reference types="vite/client" />
/// <reference types="@react-router/node" />
/// <reference types="@shopify/app-bridge-types" />

// App Bridge declares its elements (s-app-nav, ui-modal, ...) on the global JSX
// namespace, which React 19's types no longer read. Re-expose them on React.JSX.
declare module "react" {
  namespace JSX {
    interface IntrinsicElements extends globalThis.JSX.IntrinsicElements {}
  }
}

export {};
