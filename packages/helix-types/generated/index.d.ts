import type { components as ApiComponents } from "./api.js";
import type { components as ExtraComponents } from "./supplemental.js";
export type { paths, operations, components } from "./api.js";
export type ApiError = ApiComponents["schemas"]["ApiError"];
export type ApiErrorCode = ApiComponents["schemas"]["ApiErrorCode"];
export type OpenAiError = ApiComponents["schemas"]["OpenAiError"];
export type DataPutResponse = ApiComponents["schemas"]["DataPutResponse"];
export type DataConflictError = ApiComponents["schemas"]["DataConflictError"];
export type DataGetResponse = ApiComponents["schemas"]["DataGetResponse"];
export type DataKeyList = ApiComponents["schemas"]["DataKeyList"];
export type SharedKeyPage = ApiComponents["schemas"]["SharedKeyPage"];
export type FetchProxyError = ApiComponents["schemas"]["FetchProxyError"];
export type JobRequestError = ApiComponents["schemas"]["JobRequestError"];
export type MeResponse =
  import("./api.js").operations["getMe"]["responses"][200]["content"]["application/json"];
export type ConnectResult = ExtraComponents["schemas"]["ConnectResult"];
export type AppManifest = ExtraComponents["schemas"]["AppManifest"];
export type ManifestUpdate = ExtraComponents["schemas"]["ManifestUpdate"];
export interface Helix {
  connect(providerRef: string): Promise<ConnectResult>;
}
