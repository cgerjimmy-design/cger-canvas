// 零第三方依赖、跨浏览器与 Node 的命名空间/大小写无关 XML 解析器（含 XXE 防护、WebDAV 207 Multi-Status 与 S3 ListObjectsV2/Error 解析）。
import { decodeUriPartSafe } from "./sigv4";

export type XmlNode = {
    name: string;
    localName: string;
    attributes: Record<string, string>;
    children: XmlNode[];
    text: string;
};

const XML_ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
};

export function decodeXmlEntities(input: string): string {
    if (!input.includes("&")) return input;
    return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        }
        return XML_ENTITIES[entity.toLowerCase()] ?? full;
    });
}

function stripNamespace(tagName: string): string {
    const colon = tagName.indexOf(":");
    return (colon >= 0 ? tagName.slice(colon + 1) : tagName).toLowerCase();
}

function parseAttributes(raw: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const regex = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(raw)) !== null) {
        const key = stripNamespace(match[1]);
        attrs[key] = decodeXmlEntities(match[2] ?? match[3] ?? "");
    }
    return attrs;
}

export function parseXmlSafe(xml: string): XmlNode {
    if (typeof xml !== "string" || !xml.trim()) throw new Error("XML_EMPTY");
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new Error("XML_DOCTYPE_FORBIDDEN");

    const root: XmlNode = { name: "#document", localName: "#document", attributes: {}, children: [], text: "" };
    const stack: XmlNode[] = [root];
    const tokenRegex = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;

    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(xml)) !== null) {
        if (match.index > cursor) {
            const plain = xml.slice(cursor, match.index);
            if (plain) stack[stack.length - 1].text += decodeXmlEntities(plain);
        }
        cursor = tokenRegex.lastIndex;

        if (match[1] !== undefined) {
            stack[stack.length - 1].text += match[1];
            continue;
        }
        if (match[2] !== undefined) {
            const closingLocal = stripNamespace(match[2]);
            for (let i = stack.length - 1; i >= 1; i--) {
                if (stack[i].localName === closingLocal) {
                    stack.length = i;
                    break;
                }
            }
            continue;
        }
        if (match[3] !== undefined) {
            const tagName = match[3];
            const node: XmlNode = {
                name: tagName,
                localName: stripNamespace(tagName),
                attributes: parseAttributes(match[4] ?? ""),
                children: [],
                text: "",
            };
            stack[stack.length - 1].children.push(node);
            if (match[5] !== "/") stack.push(node);
        }
    }
    if (cursor < xml.length) {
        stack[stack.length - 1].text += decodeXmlEntities(xml.slice(cursor));
    }
    if (!root.children.length) throw new Error("XML_INVALID");
    return root.children[0];
}

export function findXmlChildren(node: XmlNode | undefined, localName: string): XmlNode[] {
    if (!node) return [];
    const target = localName.toLowerCase();
    return node.children.filter((child) => child.localName === target);
}

export function findXmlChild(node: XmlNode | undefined, localName: string): XmlNode | undefined {
    if (!node) return undefined;
    const target = localName.toLowerCase();
    return node.children.find((child) => child.localName === target);
}

export function xmlChildText(node: XmlNode | undefined, localName: string): string {
    const child = findXmlChild(node, localName);
    if (!child) return "";
    return flattenXmlText(child).trim();
}

function flattenXmlText(node: XmlNode): string {
    if (!node.children.length) return node.text;
    return node.text + node.children.map(flattenXmlText).join("");
}

export type WebdavEntry = {
    href: string;
    path: string;
    relativePath: string;
    name: string;
    isDirectory: boolean;
    size: number;
    lastModified: string;
    etag: string;
    weakEtag: boolean;
    contentType: string;
};

function normalizeHrefPathname(href: string): string {
    const trimmed = href.trim().replace(/\\+/g, "/");
    let pathname = trimmed;
    if (/^https?:\/\//i.test(trimmed) && URL.canParse(trimmed)) {
        pathname = new URL(trimmed).pathname.replace(/\\+/g, "/");
    } else {
        const q = pathname.indexOf("?");
        if (q >= 0) pathname = pathname.slice(0, q);
        const h = pathname.indexOf("#");
        if (h >= 0) pathname = pathname.slice(0, h);
    }
    const trailing = pathname.endsWith("/") && pathname.length > 1;
    const decoded = pathname
        .split("/")
        .filter((part, idx) => !(idx === 0 && part === ""))
        .filter(Boolean)
        .map((part) => decodeUriPartSafe(part).replace(/\\+/g, "/"))
        .join("/");
    return "/" + decoded.replace(/\/{2,}/g, "/") + (trailing && decoded ? "/" : "");
}

function parseHttpStatusCode(statusText: string): number {
    const match = statusText.match(/HTTP\/\d+(?:\.\d+)?\s+(\d{3})/i);
    return match ? Number.parseInt(match[1], 10) : 200;
}

export function normalizeEtagInfo(raw: string | null | undefined): { etag: string; weak: boolean } {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return { etag: "", weak: false };
    if (/^W\//i.test(trimmed)) {
        return { etag: trimmed.slice(2).trim(), weak: true };
    }
    return { etag: trimmed, weak: false };
}

export function parseWebdavMultistatus(xml: string, baseHref?: string): WebdavEntry[] {
    const root = parseXmlSafe(xml);
    const responses = root.localName === "multistatus"
        ? findXmlChildren(root, "response")
        : root.localName === "response"
            ? [root]
            : [];

    const normalizedBase = baseHref ? normalizeHrefPathname(baseHref).replace(/\/+$/, "") : "";
    const entries: WebdavEntry[] = [];

    for (const response of responses) {
        const href = xmlChildText(response, "href");
        if (!href) continue;

        const responseStatusText = xmlChildText(response, "status");
        if (responseStatusText) {
            const code = parseHttpStatusCode(responseStatusText);
            if (code < 200 || code >= 300) continue;
        }

        const propstats = findXmlChildren(response, "propstat");
        let activeProp: XmlNode | undefined;
        for (const propstat of propstats) {
            const statusText = xmlChildText(propstat, "status");
            const code = statusText ? parseHttpStatusCode(statusText) : 200;
            if (code >= 200 && code < 300) {
                activeProp = findXmlChild(propstat, "prop");
                if (activeProp) break;
            }
        }
        if (!activeProp && !propstats.length) {
            activeProp = findXmlChild(response, "prop");
        }

        const resourceType = findXmlChild(activeProp, "resourcetype");
        const hasCollection = Boolean(findXmlChild(resourceType, "collection"));
        const normalizedPath = normalizeHrefPathname(href);
        const isDirectory = hasCollection || (normalizedPath.endsWith("/") && normalizedPath !== "/");
        const cleanPath = normalizedPath.replace(/\/+$/, "") || "/";

        let relativePath = cleanPath;
        if (normalizedBase) {
            if (cleanPath === normalizedBase || cleanPath.toLowerCase() === normalizedBase.toLowerCase()) {
                continue;
            }
            if (cleanPath.startsWith(`${normalizedBase}/`)) {
                relativePath = cleanPath.slice(normalizedBase.length + 1);
            } else if (cleanPath.toLowerCase().startsWith(`${normalizedBase.toLowerCase()}/`)) {
                relativePath = cleanPath.slice(normalizedBase.length + 1);
            } else {
                continue;
            }
        } else {
            relativePath = cleanPath.replace(/^\/+/, "");
        }
        if (!relativePath) continue;

        const segments = relativePath.split("/").filter(Boolean);
        const displayName = xmlChildText(activeProp, "displayname");
        const name = segments[segments.length - 1] || displayName || relativePath;
        const lengthText = xmlChildText(activeProp, "getcontentlength");
        const parsedSize = Number.parseInt(lengthText, 10);
        const size = Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : 0;
        const lastModified = xmlChildText(activeProp, "getlastmodified") || xmlChildText(activeProp, "creationdate");
        const etagInfo = normalizeEtagInfo(xmlChildText(activeProp, "getetag"));
        const contentType = xmlChildText(activeProp, "getcontenttype");

        entries.push({
            href,
            path: cleanPath,
            relativePath,
            name,
            isDirectory,
            size,
            lastModified,
            etag: etagInfo.etag,
            weakEtag: etagInfo.weak,
            contentType,
        });
    }

    return entries;
}

export type S3ListedObject = {
    key: string;
    size: number;
    lastModified: string;
    etag: string;
};

export type S3ListObjectsResult = {
    isTruncated: boolean;
    nextContinuationToken: string;
    contents: S3ListedObject[];
    commonPrefixes: string[];
};

export function parseS3ListObjectsV2(xml: string): S3ListObjectsResult {
    const root = parseXmlSafe(xml);
    if (root.localName !== "listbucketresult") throw new Error("S3_LIST_XML_INVALID");
    const isTruncated = xmlChildText(root, "istruncated").toLowerCase() === "true";
    const nextContinuationToken = xmlChildText(root, "nextcontinuationtoken");
    const contents: S3ListedObject[] = findXmlChildren(root, "contents").flatMap((item) => {
        const key = xmlChildText(item, "key").replace(/\\+/g, "/");
        if (!key) return [];
        const sizeVal = Number.parseInt(xmlChildText(item, "size"), 10);
        return [{
            key,
            size: Number.isFinite(sizeVal) && sizeVal >= 0 ? sizeVal : 0,
            lastModified: xmlChildText(item, "lastmodified"),
            etag: normalizeEtagInfo(xmlChildText(item, "etag")).etag,
        }];
    });
    const commonPrefixes = findXmlChildren(root, "commonprefixes")
        .map((node) => xmlChildText(node, "prefix").replace(/\\+/g, "/"))
        .filter(Boolean);
    return { isTruncated, nextContinuationToken, contents, commonPrefixes };
}

export function parseS3ErrorXml(body: string): { code: string; message: string; requestId: string } | null {
    const trimmed = body.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
        try {
            const json = JSON.parse(trimmed) as { error?: { code?: string; message?: string }; code?: string; message?: string };
            const code = json.error?.code ?? json.code ?? "";
            const message = json.error?.message ?? json.message ?? "";
            if (code || message) return { code, message, requestId: "" };
        } catch {
            return null;
        }
    }
    if (!trimmed.startsWith("<")) return null;
    try {
        const root = parseXmlSafe(trimmed);
        const errorNode = root.localName === "error" ? root : findXmlChild(root, "error") ?? root;
        const code = xmlChildText(errorNode, "code");
        const message = xmlChildText(errorNode, "message");
        const requestId = xmlChildText(errorNode, "requestid") || xmlChildText(errorNode, "hostid");
        if (!code && !message) return null;
        return { code, message, requestId };
    } catch {
        return null;
    }
}
