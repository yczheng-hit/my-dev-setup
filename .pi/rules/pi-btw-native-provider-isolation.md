<!-- project-env:template id=pi-btw-native-provider-isolation sig=26fca2ae0cb4 -->
# Pi BTW 子会话原生 Provider 隔离与零宿主补丁约束

- 触发条件：修改 tools/pi-btw-split 子会话创建、Provider 绑定或排查与第三方原生 Provider（如 @buyong/pi-devin）的并发/状态冲突
- 规则摘要：禁止通过魔改宿主或第三方混淆包解决扩展冲突；BTW 子会话必须为有状态原生 Provider 创建独立扩展实例并严格隔离工具与生命周期。

## 具体要求
- 优先在本地扩展源码（如 tools/pi-btw-split）从源头修复问题，禁止对宿主或第三方混淆产物（如 @buyong/pi-devin）打高维护成本补丁。
- 创建 BTW 子会话或摘要会话时，禁止直接将主会话的 nativeProvider 对象引用塞入子 ModelRuntime；应通过独立的 DefaultResourceLoader 重新加载对应 Provider 扩展，为子会话实例化隔离的 Provider 状态机。
- 子会话执行 bindExtensions 后，必须重新调用 session.setActiveToolsByName(...) 收紧激活工具列表，防止 Provider 扩展附带的私有工具（如 sidekick）泄漏到 BTW 或只读模式。
- 子会话清理、重置或关闭时必须触发子会话的 session_shutdown，确保独立 Provider 实例被干净回收。
