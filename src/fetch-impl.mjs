// 宿主注入的 fetch 出口。契约铁律：fetch 用宿主注入的 options.fetch，没有才用 globalThis.fetch。
//
// 注入是**实例级**的：工厂把 options.fetch 挂到该实例的 credential.fetcher 上，
// http / 媒体下载 / loader 透传统一走 `credential.fetcher ?? fetchWith`。
// 绝不挂模块级单例——同进程多实例（网关/GUI/重载）会互相覆盖，后建实例赢者通吃，
// 一次无注入的实例化还会把所有已注入实例复位回 globalThis.fetch（audit-107 P1-1）。
//
// fetchWith 不固化 globalThis.fetch：每次调用读当前值，测试里后置的 fetch 桩才能生效。

/** 当前进程默认的 fetch 出口（调用时刻的 globalThis.fetch）。 */
export function fetchWith(...args) {
  return globalThis.fetch(...args)
}

/** 把实例的 fetch 出口挂到凭据上；未注入（null）时保持回退语义。 */
export function withFetcher(credential, fetcher) {
  return { ...credential, fetcher: typeof fetcher === "function" ? fetcher : null }
}

/** 凭据携带的实例出口优先，否则回退进程默认。 */
export function fetcherOf(credential) {
  return typeof credential?.fetcher === "function" ? credential.fetcher : fetchWith
}
