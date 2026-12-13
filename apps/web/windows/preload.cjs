const { contextBridge, ipcRenderer } = require("electron");
if (process.isMainFrame) {
    const handler = channel => ({postMessage: async request => {
        const result = await ipcRenderer.invoke(channel, request);
        if (result.error) throw Error(result.error);
        return result.value;
    }});
    contextBridge.exposeInMainWorld("webkit", {messageHandlers:{
        canvasBucket:handler("canvas-bucket"), canvasSubscriptions:handler("subscriptions"), canvasLink:handler("canvas-link"), canvasVoice:handler("voice"),
    }});
}
