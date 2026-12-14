import type { PeerId, SignalMessage, SignalingSession, Unsubscribe } from '@open4wd/interfaces';

/**
 * 回報伺服器未轉發（目標不在房域、已見表達到上限）而退回的 signal 的 transport 表面；收到回報的上層可改經
 * 其他通道送同一則訊息。
 * 每則退回的 signal 至多回報一次。
 */
export interface UndeliveredSignalSource {
  onUndelivered(handler: (target: PeerId, message: SignalMessage) => void): Unsubscribe;
}

/** 判斷 session 是否提供退回 signal 的回報。 */
export function hasUndeliveredSignalSource<T extends SignalingSession>(
  session: T,
): session is T & UndeliveredSignalSource {
  return typeof (session as Partial<UndeliveredSignalSource>).onUndelivered === 'function';
}

type MessageHandler = Parameters<SignalingSession['onMessage']>[0];
type PeerJoinedHandler = Parameters<NonNullable<SignalingSession['onPeerJoined']>>[0];
type PeerLeftHandler = Parameters<NonNullable<SignalingSession['onPeerLeft']>>[0];
type CloseHandler = Parameters<NonNullable<SignalingSession['onClose']>>[0];

/** signaling session transport adapter 共用的 handler 集合。 */
export interface SignalingSessionObserverSets {
  messages: Set<MessageHandler>;
  joined: Set<PeerJoinedHandler>;
  left: Set<PeerLeftHandler>;
  close: Set<CloseHandler>;
}

/** 為 signaling session 建立共用 subscribe／unsubscribe surface。 */
export function createSignalingSessionObservers(
  sets: SignalingSessionObserverSets,
  notifyCloseImmediately: () => boolean,
): Pick<SignalingSession, 'onMessage' | 'onPeerJoined' | 'onPeerLeft' | 'onClose'> {
  return {
    onMessage: (handler) => {
      sets.messages.add(handler);
      return () => sets.messages.delete(handler);
    },
    onPeerJoined: (handler) => {
      sets.joined.add(handler);
      return () => sets.joined.delete(handler);
    },
    onPeerLeft: (handler) => {
      sets.left.add(handler);
      return () => sets.left.delete(handler);
    },
    onClose: (handler) => {
      sets.close.add(handler);
      if (notifyCloseImmediately()) handler();
      return () => sets.close.delete(handler);
    },
  };
}
