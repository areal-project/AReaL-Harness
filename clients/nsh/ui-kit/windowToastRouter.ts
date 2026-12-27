export type Notice = { message: string | (() => string) };
export type NoticeWindow = "main" | "native-settings";

export function createWindowToastRouter() {
  const hosts = new Map<NoticeWindow, (notice: Notice) => void>();
  return {
    register(id: NoticeWindow, receive: (notice: Notice) => void) {
      hosts.set(id, receive);
      return () => {
        if (hosts.get(id) === receive) hosts.delete(id);
      };
    },
    notify(message: Notice["message"], id: NoticeWindow = "main") {
      hosts.get(id)?.({ message });
    },
  };
}
