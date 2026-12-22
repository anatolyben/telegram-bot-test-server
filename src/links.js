/**
 * Links as TDLib reads, checks and rewrites them (tdutils HttpUrl.cpp,
 * LinkManager.cpp).
 */
import net from "node:net";
import { domainToUnicode } from "node:url";

/**
 * Why TDLib's parse_url cannot read a file's HTTP URL, or null when it can
 * (tdutils HttpUrl.cpp). A URL without a protocol reads as http.
 */
export function unparsableUrl(url) {
  const protocol = /^([^:/?#@[\]]*):\/\//.exec(url);
  if (protocol && !["http", "https"].includes(protocol[1].toLowerCase())) {
    return "Unsupported URL protocol";
  }
  const authority = url
    .slice(protocol ? protocol[0].length : 0)
    .split(/[/?#]/)[0];
  let colon = authority.length - 1;
  while (colon > 0 && !":]@".includes(authority[colon])) colon -= 1;
  let userinfoHost = authority;
  if (colon > 0 && authority[colon] === ":") {
    const port = authority.slice(colon + 1);
    if (!/^0*[1-9]\d*$/.test(port) || Number(port) > 65535) {
      return "Wrong port number specified in the URL";
    }
    userinfoHost = authority.slice(0, colon);
  }
  const at = userinfoHost.lastIndexOf("@");
  const userinfo = at === -1 ? "" : userinfoHost.slice(0, at);
  const host = userinfoHost.slice(at + 1);
  const ipv6 = host.startsWith("[") && host.endsWith("]");
  if (ipv6) {
    const address = host.length > 2 ? host.slice(1, -1) : host;
    // inet_pton takes no zone index.
    if (!net.isIPv6(address) || address.includes("%")) {
      return "Wrong IPv6 address specified in the URL";
    }
  }
  if (host === "") return "URL host is empty";
  if (host === ".") return "Host is invalid";
  if (ipv6) return null;
  // Letters, digits, RFC 3986's other allowed characters, percent-encoded
  // bytes and any non-ASCII character.
  const disallowed = (part, name, colonAllowed) => {
    for (let i = 0; i < part.length; i += 1) {
      const char = part[i];
      if (
        /[\w.\-!$,~*'();&+=]/.test(char) ||
        (colonAllowed && char === ":") ||
        char.charCodeAt(0) >= 128
      ) {
        continue;
      }
      if (char !== "%") return `Disallowed character in URL ${name}`;
      if (!/^[\da-f]{2}$/i.test(part.slice(i + 1, i + 3))) {
        return `Wrong percent-encoded symbol in URL ${name}`;
      }
      i += 2;
    }
    return null;
  };
  return (
    disallowed(host, "host", false) ?? disallowed(userinfo, "userinfo", true)
  );
}

/**
 * The parts of an HTTP URL TDLib's parse_url reads (tdutils HttpUrl.cpp),
 * for a URL unparsableUrl accepts: the protocol (http without one), user
 * info, the host in ASCII lower case, the port given, and the rest, which
 * starts with "/", loses trailing spaces and has bytes up to 0x20
 * percent-encoded.
 */
export function urlParts(url) {
  const protocol = /^([^:/?#@[\]]*):\/\//.exec(url);
  const rest = url.slice(protocol ? protocol[0].length : 0);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  let colon = authority.length - 1;
  while (colon > 0 && !":]@".includes(authority[colon])) colon -= 1;
  const hasPort = colon > 0 && authority[colon] === ":";
  const userinfoHost = hasPort ? authority.slice(0, colon) : authority;
  const at = userinfoHost.lastIndexOf("@");
  const host = userinfoHost
    .slice(at + 1)
    .replace(/[A-Z]/g, (char) => char.toLowerCase());
  const query = (end === -1 ? "" : rest.slice(end)).replace(
    /[ \t\r\n\0\v]+$/,
    "",
  );
  return {
    protocol: protocol ? protocol[1].toLowerCase() : "http",
    userinfo: at === -1 ? "" : userinfoHost.slice(0, at),
    host,
    ipv6: host.startsWith("["),
    port: hasPort ? Number(authority.slice(colon + 1)) : 0,
    query: `${query.startsWith("/") ? "" : "/"}${query}`.replace(
      /[\0-\x20]/g,
      (char) =>
        `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    ),
  };
}

/**
 * A text link's URL as TDLib checks and rewrites it (LinkManager::check_link):
 * a tg:, ton: or tonsite: link keeps its scheme and needs a host of letters,
 * digits, "-" and "_"; any other must be an HTTP URL whose host has a dot,
 * and comes back as HttpUrl::get_url writes it. Returns { url } or { error }.
 */
export function checkLink(link) {
  const scheme = ["tg", "ton", "tonsite"].find(
    (name) => link.slice(0, name.length + 1).toLowerCase() === `${name}:`,
  );
  let rest = scheme ? link.slice(scheme.length + 1) : link;
  if (scheme && rest.startsWith("//")) rest = rest.slice(2);
  const unparsable = unparsableUrl(rest);
  if (unparsable) return { error: unparsable };
  const url = urlParts(rest);
  if (scheme) {
    if (
      rest.slice(0, 7).toLowerCase() === "http://" ||
      url.protocol === "https" ||
      url.userinfo ||
      url.port ||
      url.ipv6
    ) {
      return { error: scheme === "tg" ? "Wrong tg URL" : "Wrong ton URL" };
    }
    if (
      /[^a-z0-9_.-]/.test(url.host) ||
      (scheme !== "tonsite" && url.host.includes("."))
    ) {
      return { error: "Unallowed characters in URL host" };
    }
    const query = url.query[1] === "?" ? url.query.slice(1) : url.query;
    return { url: `${scheme}://${url.host}${query}` };
  }
  if (!url.host.includes(".") && !url.ipv6) return { error: "Wrong HTTP URL" };
  return {
    url: `${url.protocol}://${url.userinfo ? `${url.userinfo}@` : ""}${url.host}${url.port ? `:${url.port}` : ""}${url.query}`,
  };
}

/**
 * A link that must be HTTPS, checked and rewritten as checkLink does it. The
 * protocol is checked once the URL can be read (LinkManager::check_link_impl).
 */
export function checkHttpsLink(link) {
  const checked = checkLink(link);
  const scheme = /^(tg|ton|tonsite):(\/\/)?/i.exec(link)?.[0] ?? "";
  const error =
    unparsableUrl(link.slice(scheme.length)) ??
    (/^https:/i.test(link) ? checked.error : "Only HTTPS links are allowed");
  return error ? { error } : checked;
}

/**
 * The user a tg://user?id= link names, as TDLib's
 * LinkManager::get_link_user_id reads it, or null.
 */
export function linkUserId(url) {
  const link = /^tg:(?:\/\/)?user(?=[/?#]|$)\/?\?([^#]*)/.exec(
    url.replace(/[A-Z]/g, (char) => char.toLowerCase()),
  );
  if (!link) return null;
  for (const parameter of link[1].split("&")) {
    const equals = parameter.indexOf("=");
    if ((equals === -1 ? parameter : parameter.slice(0, equals)) !== "id") {
      continue;
    }
    const value = equals === -1 ? "" : parameter.slice(equals + 1);
    if (!/^-?\d+$/.test(value)) return null;
    const id = BigInt(value);
    // UserId::is_valid: from 1 to 2^40 - 1.
    return id > 0n && id < 2n ** 40n ? Number(id) : null;
  }
  return null;
}

/** Whether TDLib takes a character past ASCII into a URL. */
export function isUrlUnicodeSymbol(char) {
  const code = char.codePointAt(0);
  if (code >= 0x2000 && code <= 0x206f) {
    // Zero-width non-joiner and joiner, and dashes.
    return (
      code === 0x200c || code === 0x200d || (code >= 0x2010 && code <= 0x2015)
    );
  }
  return !/^\p{Z}$/u.test(char);
}

/**
 * The top-level domain of a link's host, "" for an IPv4 address, or null when
 * no link may have the host (TDLib fix_url): each part but the last has up to
 * 63 bytes and none ends with "-", the last has two characters or more, and
 * neither it nor the part before it has a "_".
 */
export function linkHostTld(host) {
  const parts = host.split(".");
  const tld = parts.pop();
  if (
    parts.length === 0 ||
    tld === "" ||
    tld.endsWith("-") ||
    parts.some(
      (part) =>
        part === "" || Buffer.byteLength(part) >= 64 || part.endsWith("-"),
    )
  ) {
    return null;
  }
  const isOctet = (part) =>
    /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255;
  if (parts.length === 3 && [...parts, tld].every(isOctet)) return "";
  if (/^[0-9.]*$/.test(host) || [...tld].length <= 1) return null;
  const allowed = tld.startsWith("xn--")
    ? /^xn--[A-Za-z0-9]{2,}$/.test(tld)
    : !/[_-]/.test(tld);
  return allowed && !parts.at(-1).includes("_") ? tld : null;
}

/**
 * Whether Telegram's server takes a link checkLink let through and rewrote. It
 * drops others from a text and refuses them on a button. Its rule is not
 * public: this one gives its answer for each of some 580 links it was sent,
 * and is close to how TDLib finds links in a text. The host is a domain or an
 * IPv4 address, without user info. The rest has no space, quote or angle
 * bracket, but for one at its very end. A tonsite: link's host is one of
 * these too; a tg: or ton: link's has up to 253 characters.
 */
export function takesLink(url) {
  const [scheme] = /^(?:tg|ton|tonsite)(?=:\/\/)/i.exec(url) ?? [];
  const { userinfo, host, query } = urlParts(
    scheme ? url.slice(scheme.length + 3) : url,
  );
  if (!takesRest(query)) return false;
  if (scheme && !/^tonsite$/i.test(scheme)) return host.length <= 253;
  const tld = linkHostTld(host);
  // The part before the top-level domain, which has up to 64 characters.
  const name = tld ? host.slice(0, -tld.length - 1) : "";
  if (
    userinfo ||
    tld === null ||
    [...tld.replace(/^xn--/, "")].length > 64 ||
    name.length > 253
  ) {
    return false;
  }
  return (
    host !== "teiegram.org" &&
    [...host].every((char) =>
      char < "\u00c0" ? /[.a-z0-9_-]/.test(char) : isLinkSymbol(char),
    )
  );
}

/** A character of a link; TDLib's search for links takes two more. */
const isLinkSymbol = (char) =>
  isUrlUnicodeSymbol(char) && !"\u0085\u180e".includes(char);

/** Whether Telegram takes what follows a link's host. */
const takesRest = (query) =>
  [...query.replace(/["<>«»]$/, "")].every(
    (char) => !'"<>«»'.includes(char) && isLinkSymbol(char),
  );

/**
 * The URL Telegram's server shows for a link's preview, or null when it makes
 * none, as it answered for each of some 100 links: an HTTP link it takes
 * (takesLink), to a domain that is not .local, .onion or .i2p, on port 80 or
 * 443. It drops the port, user info, fragment, and slashes and question marks
 * that end the path and the query, decodes an xn-- domain, and
 * percent-encodes the rest. Not modeled: for a page it knows it shows the
 * page's own URL, which may be another.
 */
export function previewUrl(link) {
  if (unparsableUrl(link)) return null;
  const { protocol, host, port, query } = urlParts(link);
  const [, path, search] = /^\/*([^?#]*?)\/*(?:\?([^#]*?)\?*)?(?:#.*)?$/s.exec(
    query,
  );
  if (
    ![0, 80, 443].includes(port) ||
    !takesLink(`${protocol}://${host}${query}`) ||
    linkHostTld(host) === "" ||
    /\.(?:local|onion|i2p)$/.test(host)
  ) {
    return null;
  }
  const domain = host
    .toLowerCase()
    .replace(/(?<=^|\.)xn--[^.]*/g, (label) => domainToUnicode(label) || label);
  const rest = `/${path}${search ? `?${search}` : ""}`.replace(
    /["<>\\^`{|}\x7f]|[^\0-\x7f]/gu,
    (char) =>
      [...Buffer.from(char)]
        .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
        .join(""),
  );
  return `${protocol}://${domain}${rest}`;
}
