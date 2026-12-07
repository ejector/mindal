// Shape of `window.mindal`, shared by the preload and the renderer.
export interface MindalApi {
  readonly platform: string;
}

declare global {
  interface Window {
    readonly mindal: MindalApi;
  }
}
