declare module "ali-oss" {
    export default class OSS {
        constructor(config: {
            region: string; endpoint: string; bucket: string; accessKeyId: string; accessKeySecret: string;
            authorizationV4: true; secure: true; stsToken?: string;
        });
        signatureUrlV4(method: "PUT" | "GET", expires: number, request: { headers?: Record<string, string>; queries?: Record<string, string | null> }, key: string): Promise<string>;
    }
}
