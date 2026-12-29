// Small subset of the promise APIs shared by Chrome and Edge.
interface ExtensionTab {
  id?: number;
  windowId: number;
  url?: string;
  pendingUrl?: string;
  status?: string;
  incognito: boolean;
}

interface WorkspaceBinding {
  tabId: number;
  documentId: string;
}

declare const chrome: {
  tabs: {
    query(query: { active: true; currentWindow: true }): Promise<ExtensionTab[]>;
    get(id: number): Promise<ExtensionTab>;
    update(id: number, options: { active: true }): Promise<ExtensionTab>;
  };
  scripting: {
    executeScript<T extends unknown[], R>(options: {
      target: { tabId: number; documentIds?: string[] };
      func: (...args: T) => R;
      args: T;
    }): Promise<{ documentId?: string; frameId: number; result?: R }[]>;
  };
  storage: {
    session: {
      get(key: string): Promise<Record<string, WorkspaceBinding | undefined>>;
      set(entry: Record<string, WorkspaceBinding>): Promise<void>;
      remove(key: string): Promise<void>;
    };
  };
};
