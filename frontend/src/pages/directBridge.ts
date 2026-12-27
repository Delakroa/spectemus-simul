export interface RoomState {
  role: "guest" | "host";
  id: number;
  socialId?: string;
  name: string;
  phase: string;
  inviteId?: string;
  reviewId?: string;
  hostFingerprint?: string;
  secondsLeft?: number;
  roomSecondsLeft?: number;
  connection: {
    phase: string;
    retrying?: boolean;
    code?: string;
    name?: string;
    requestId?: string;
    routeRequestId?: string;
    mediaId?: string;
  };
}
export interface Qr {
  size: number;
  pixels: number[];
}
type PartListener = (id: string, seq: number, bytes: Uint8Array, demo?: boolean) => void;
interface RoomBridge {
  canLan: boolean;
  onConversation?: (
    listener: (socialId: string, kind: "voice" | "chat", data: unknown) => void,
  ) => () => void;
  onState: (listener: (state: RoomState) => void) => () => void;
  onPart: (listener: PartListener) => () => void;
  invoke: (command: string, id: number, ...args: unknown[]) => Promise<unknown>;
}
export interface MediaControl {
  authorize: (id?: string, recovering?: boolean) => void;
  dispose: () => void;
}
type Method = (...args: unknown[]) => Promise<unknown>;
type Factory = (
  api: {
    waitForEnd: boolean;
    sendPart: Method;
    appended: Method;
    failVideo: Method;
    onPart: (listener: PartListener) => void;
  },
  element: (id: string) => HTMLElement | null,
) => MediaControl;
declare global {
  interface Window {
    spectemusRoom: RoomBridge;
    connectionLabel: (phase: string) => string;
    createDirectPlayer: Factory;
    createDirectBroadcast: Factory;
  }
}
