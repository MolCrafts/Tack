/**
 * What a browser client gets from its host: DSH's page passes React in (build.mjs
 * wraps each client in its factory), and esbuild turns stylesheets into text and
 * pictures into URLs. React's own types are not installed, so elements are loose;
 * tsconfig.clients.json checks names, imports, hooks and the calls into typed modules.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const React: any;

declare namespace JSX {
  type Element = any;
  interface IntrinsicElements {
    [name: string]: any;
  }
  interface IntrinsicAttributes {
    key?: string | number;
  }
  /** A component's props as its destructured parameter names them. Plain JavaScript cannot say which are needed, so none is; a prop it does not know is an error. */
  type LibraryManagedAttributes<Component, Props> = Partial<Props> & { children?: any };
}

/** The panels' forms have text fields only, no files. */
interface FormData {
  get(name: string): string | null;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}

declare module "*.css" {
  const text: string;
  export default text;
}

declare module "*.svg" {
  const url: string;
  export default url;
}
