#!/usr/bin/env python3
"""Generate standalone structural types from the bounded Host JSON Schema."""

import argparse
import copy
import hashlib
import json
from pathlib import Path
import re
import sys
import subprocess

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = Path("schemas/areal-host-protocol-v1.json")
OUTPUTS = (
    Path("core/host-protocol/generated/host_protocol.rs"),
    Path("clients/gui/packages/client/generated/host-protocol.d.ts"),
    Path("clients/client-ts/generated/host-protocol.ts"),
)
ANNOTATIONS = {
    "description",
    "title",
    "examples",
    "default",
    "$comment",
    "x-source",
    "x-maxUtf8Bytes",
    "x-maxJsonBytes",
    "x-opaque",
    "x-nonWhitespace",
    "x-constraints",
    "x-sensitive",
}
CONSTRAINTS = {
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "uniqueItems",
    "pattern",
    "format",
    "minProperties",
    "maxProperties",
}
KEYWORDS = (
    ANNOTATIONS
    | CONSTRAINTS
    | {
        "$ref",
        "type",
        "const",
        "enum",
        "properties",
        "required",
        "if",
        "then",
        "allOf",
        "not",
        "additionalProperties",
        "items",
        "prefixItems",
        "oneOf",
        "anyOf",
    }
)


def pascal(value):
    return "".join(
        part[:1].upper() + part[1:] for part in re.split(r"[^A-Za-z0-9]+", value) if part
    )


def snake(value):
    value = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", value).lower()
    return (
        "r#" + value
        if value
        in {
            "type",
            "match",
            "ref",
            "self",
            "loop",
            "move",
            "where",
            "use",
            "mod",
            "enum",
            "struct",
            "fn",
            "async",
            "await",
            "in",
            "as",
            "super",
            "crate",
        }
        else value
    )


def boolean_dependency(value):
    if value.get("type") == "object":
        props = value.get("properties", {})
        for flag, prop in props.items():
            guard = {"required": [flag], "properties": {flag: {"const": True}}}
            if prop == {"type": "boolean"} and value.get("if") == guard:
                for field in props:
                    if field != flag and value.get("then") == {"required": [field]}:
                        return flag, field
    return None


def validate_schema(document, root=ROOT):
    core_document = json.loads((root / "schemas/areal-core-v1.json").read_text())
    definitions = document["$defs"]
    root_keywords = {
        "$schema",
        "$id",
        "$defs",
        "title",
        "description",
        "anyOf",
        "x-current",
        "x-proposals",
    }
    if set(document) - root_keywords:
        raise ValueError(f"unsupported root keywords {sorted(set(document) - root_keywords)}")

    def visit(value, path):
        if not isinstance(value, dict):
            raise ValueError(f"{path}: schemas must be objects")
        unknown = set(value) - KEYWORDS
        if unknown:
            raise ValueError(f"{path}: unsupported keywords {sorted(unknown)}")
        if "$ref" in value:
            ref = value["$ref"]
            if set(value) - ANNOTATIONS != {"$ref"}:
                raise ValueError(f"{path}: reference siblings are unsupported")
            if ref.startswith("urn:areal:core-protocol:v1#/"):
                if not path.startswith("WorkbenchPrivate"):
                    raise ValueError(f"{path}: external Core contracts are private-only")
                current = core_document
                try:
                    for part in ref.split("#/", 1)[1].split("/"):
                        current = current[part.replace("~1", "/").replace("~0", "~")]
                except (KeyError, TypeError):
                    raise ValueError(f"{path}: unresolved Core reference {ref}") from None
                return
            if not ref.startswith("#/$defs/") or ref[8:] not in definitions:
                raise ValueError(f"{path}: unresolved reference {ref}")
            if set(value) - ANNOTATIONS != {"$ref"}:
                raise ValueError(f"{path}: reference siblings are unsupported")
            return
        if value.get("x-opaque"):
            if any(key in value for key in ("if", "then", "allOf", "not")):
                raise ValueError(f"{path}: opaque values cannot declare a conditional refinement")
            if not value.get("description") or not value.get("x-source"):
                raise ValueError(f"{path}: opaque leaves require rationale and owner")
            return
        if "not" in value:
            raise ValueError(f"{path}: standalone not is unsupported")
        combinations = [key for key in ("oneOf", "anyOf") if key in value]
        if combinations:
            if len(combinations) != 1 or set(value) - ANNOTATIONS != set(combinations):
                raise ValueError(f"{path}: unsupported union siblings")
            variants = value[combinations[0]]
            if len(variants) < 2:
                raise ValueError(f"{path}: union needs at least two variants")
            for index, variant in enumerate(variants):
                visit(variant, f"{path}/{index}")
            return
        kind = value.get("type")
        if not isinstance(kind, str) or kind not in {
            "object",
            "array",
            "string",
            "integer",
            "number",
            "boolean",
            "null",
        }:
            raise ValueError(f"{path}: missing or unsupported type {kind}")
        if "enum" in value and (
            kind != "string" or not all(isinstance(v, str) for v in value["enum"])
        ):
            raise ValueError(f"{path}: only string enums are supported")
        if "enum" in value and (not value["enum"] or len(set(value["enum"])) != len(value["enum"])):
            raise ValueError(f"{path}: enum must contain distinct values")
        if "const" in value and not isinstance(value["const"], (str, int, float, bool)):
            raise ValueError(f"{path}: unsupported const")
        if ("if" in value or "then" in value) and not boolean_dependency(value):
            guard, refinement = value.get("if"), value.get("then")
            properties = value.get("properties", {})
            if not (
                kind == "object"
                and isinstance(guard, dict)
                and set(guard) == {"required"}
                and isinstance(guard["required"], list)
                and len(guard["required"]) == 1
                and isinstance(guard["required"][0], str)
                and guard["required"][0] in properties
                and guard["required"][0] not in value.get("required", [])
                and isinstance(refinement, dict)
                and set(refinement) == {"properties"}
                and isinstance(refinement["properties"], dict)
                and len(refinement["properties"]) == 1
            ):
                raise ValueError(f"{path}: unsupported property presence condition")
            field, rule = next(iter(refinement["properties"].items()))
            if not (
                field in value.get("required", [])
                and field in properties
                and properties[field].get("type") == "integer"
                and isinstance(rule, dict)
                and set(rule) == {"const"}
                and type(rule["const"]) is int
            ):
                raise ValueError(
                    f"{path}: conditional refinement must constrain a required integer to a constant"
                )
        if "allOf" in value:
            clauses = value["allOf"]
            properties = value.get("properties", {})
            required = set(value.get("required", []))
            if kind != "object" or not isinstance(clauses, list) or not clauses:
                raise ValueError(f"{path}: unsupported allOf refinement")

            def declared_optional_nested(schema_node, field_name):
                if "$ref" in schema_node:
                    ref = schema_node["$ref"]
                    if not ref.startswith("#/$defs/") or ref[8:] not in definitions:
                        return False
                    schema_node = definitions[ref[8:]]
                if "anyOf" in schema_node or "oneOf" in schema_node:
                    variants = schema_node.get("anyOf", schema_node.get("oneOf"))
                    return bool(variants) and all(
                        declared_optional_nested(variant, field_name) for variant in variants
                    )
                return (
                    schema_node.get("type") == "object"
                    and field_name in schema_node.get("properties", {})
                    and field_name not in schema_node.get("required", [])
                )

            for idx, clause in enumerate(clauses):
                if not isinstance(clause, dict) or set(clause) != {"not"}:
                    raise ValueError(
                        f"{path}/allOf/{idx}: only mutual-exclusion not clauses are supported"
                    )
                exclusion = clause["not"]
                if (
                    not isinstance(exclusion, dict)
                    or not set(exclusion).issubset({"required", "properties"})
                    or "required" not in exclusion
                ):
                    raise ValueError(f"{path}/allOf/{idx}: unsupported exclusion shape")
                pair = exclusion["required"]
                if (
                    not isinstance(pair, list)
                    or len(pair) != 2
                    or len(set(pair)) != 2
                    or not all(
                        isinstance(name, str) and name in properties and name not in required
                        for name in pair
                    )
                ):
                    raise ValueError(
                        f"{path}/allOf/{idx}: exclusion must name two distinct optional properties"
                    )
                if "properties" in exclusion:
                    nested_props = exclusion["properties"]
                    if not isinstance(nested_props, dict) or len(nested_props) != 1:
                        raise ValueError(
                            f"{path}/allOf/{idx}: nested exclusion must target one property"
                        )
                    nested_key, nested_rule = next(iter(nested_props.items()))
                    if (
                        nested_key not in pair
                        or not isinstance(nested_rule, dict)
                        or set(nested_rule) != {"required"}
                        or not isinstance(nested_rule["required"], list)
                        or len(nested_rule["required"]) != 1
                        or not isinstance(nested_rule["required"][0], str)
                        or not declared_optional_nested(
                            properties[nested_key], nested_rule["required"][0]
                        )
                    ):
                        raise ValueError(
                            f"{path}/allOf/{idx}: nested exclusion must target one declared optional field"
                        )
        if kind == "object":
            properties = value.get("properties", {})
            if not set(value.get("required", [])).issubset(properties):
                raise ValueError(f"{path}: required property not declared")
            for key, child in properties.items():
                if not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_]*", key):
                    raise ValueError(f"{path}: unsupported property name {key}")
                visit(child, f"{path}/{key}")
            extra = value.get("additionalProperties", True)
            if isinstance(extra, dict):
                if properties:
                    raise ValueError(
                        f"{path}: typed additionalProperties with named properties is unsupported"
                    )
                visit(extra, f"{path}/additionalProperties")
            elif not isinstance(extra, bool):
                raise ValueError(f"{path}: invalid additionalProperties")
        if kind == "array":
            if "prefixItems" in value:
                items = value["prefixItems"]
                if (
                    not isinstance(items, list)
                    or not items
                    or value.get("items") is not False
                    or value.get("minItems") != len(items)
                    or value.get("maxItems") != len(items)
                ):
                    raise ValueError(f"{path}: tuple arrays must have an exact closed length")
                for index, item in enumerate(items):
                    visit(item, f"{path}/prefixItems/{index}")
            else:
                visit(value["items"], f"{path}/items")

    for name, value in definitions.items():
        if not re.fullmatch(r"[A-Z][A-Za-z0-9]*", name):
            raise ValueError(f"invalid definition name {name}")
        visit(value, name)
    if "anyOf" in document:
        visit({"anyOf": document["anyOf"]}, "root")
    for transport in ("local", "remote", "loopback"):
        methods = document["x-current"][transport]["methods"]
        for method, entry in methods.items():
            if transport == "remote" and entry.get("x-lane") not in (
                "control",
                "query",
                "mutation",
            ):
                raise ValueError(f"{transport}/{method}: invalid or missing x-lane")
            for kind in ("request", "result"):
                visit({"$ref": entry[kind]}, f"{transport}/{method}/{kind}")
            request = definitions[entry["request"][8:]]
            if (
                request["properties"]["method"].get("const") != method
                or request.get("additionalProperties") is not False
            ):
                raise ValueError(
                    f"{transport}/{method}: request envelope must be closed and method-specific"
                )


def swarm_lanes(root):
    source = (root / "core/host/src/swarm.rs").read_text()
    lanes = {}
    for name, lane in (("WRITES", "mutation"), ("QUERIES", "query"), ("CONTROLS", "control")):
        match = re.search(rf"const {name}: &\[&str\] = &\[(.*?)\];", source, re.S)
        if not match:
            raise ValueError(f"Swarm {name} inventory missing")
        for method in re.findall(r'"(swarm\.[a-zA-Z.]+)"', match[1]):
            if method in lanes:
                raise ValueError(f"Duplicate Swarm method {method}")
            lanes[method] = lane
    return lanes


def current_inventory(root):
    swarm = set(swarm_lanes(root))
    server = (root / "core/host/src/server.rs").read_text()
    subscription = (root / "core/host/src/subscription/host.rs").read_text()
    remote = (root / "core/host/src/gateway/session.rs").read_text()
    match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", remote, re.S)
    if not match:
        raise ValueError("Remote METHODS declaration moved; update inventory extractor")
    catalog_match = re.search(r"const CATALOG_METHODS: &\[&str\] = &\[(.*?)\];", remote, re.S)
    if not catalog_match:
        raise ValueError("Negotiated catalog inventory missing")
    deferred = re.search(r"const DEFERRED_METHODS: &\[&str\] = &\[(.*?)\];", remote, re.S)
    if not deferred:
        raise ValueError("Deferred method inventory missing")
    browser_match = re.search(r"const BROWSER_METHODS: &\[&str\] = &\[(.*?)\];", remote, re.S)
    if not browser_match:
        raise ValueError("Browser method inventory missing")
    browser = set(re.findall(r'"(browser[.a-z]+)"', browser_match[1]))
    native = re.search(r"const NATIVE_METHODS:\s*&\[&str\]\s*=\s*&\[(.*?)\];", server, re.S)
    if not native:
        raise ValueError("Native control inventory missing")
    local = (
        browser
        | {"command.read", "subscription.close"}
        | set(re.findall(r'"([A-Za-z][A-Za-z0-9_.:/-]*)"', native[1]))
    )
    for source, start, end in (
        (server, "fn client_state(", "fn "),
        (server, "async fn dispatch(&self", "async fn register("),
        (subscription, "async fn subscription_dispatch(", "\n    async fn "),
    ):
        offset = source.index(start)
        body = source[offset:]
        if start == "fn client_state(":
            body = body[: body.index("\n    fn ", 1)]
        elif end in body[len(start) :]:
            body = body[: body.index(end, len(start))]
        for arm in re.findall(r'((?:"[A-Za-z][A-Za-z0-9_.:/-]*"\s*(?:\|\s*)?)+)\s*=>', body):
            local.update(re.findall(r'"([A-Za-z][A-Za-z0-9_.:/-]*)"', arm))
    connection = server[
        server.index("async fn connection_loop(") : server.index(
            "impl Host {", server.index("async fn connection_loop(")
        )
    ]
    local.update(re.findall(r'request\.method\s*==\s*"([A-Za-z][A-Za-z0-9_.:/-]*)"', connection))
    dispatch_connection = server[
        server.index("async fn dispatch_connection(") : server.index("async fn dispatch(&self")
    ]
    local.update(re.findall(r'method\s*==\s*"([A-Za-z][A-Za-z0-9_.:/-]*)"', dispatch_connection))
    loopback = (root / "core/host/src/loopback.rs").read_text()
    loopback_match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", loopback, re.S)
    if not loopback_match:
        raise ValueError("Loopback METHODS declaration moved; update inventory extractor")
    shared_reads = (root / "core/host/src/gateway/shared_reads.rs").read_text()
    read_match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", shared_reads, re.S)
    if not read_match:
        raise ValueError("Negotiated read METHODS declaration moved; update inventory extractor")
    uploads = (root / "core/host/src/gateway/uploads.rs").read_text()
    upload_match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", uploads, re.S)
    if not upload_match:
        raise ValueError("Negotiated write METHODS declaration moved; update inventory extractor")
    workbench = (root / "core/host/src/workbench_route.rs").read_text()
    workbench_match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", workbench, re.S)
    if not workbench_match:
        raise ValueError("Workbench METHODS declaration moved; update inventory extractor")
    plugins = (root / "core/host/src/plugins.rs").read_text()
    plugins_match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", plugins, re.S)
    if not plugins_match:
        raise ValueError("Plugin METHODS declaration moved; update inventory extractor")
    bots = (root / "core/host/src/bots.rs").read_text()
    bots_match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", bots, re.S)
    if not bots_match:
        raise ValueError("Bots METHODS declaration moved; update inventory extractor")
    diagnostics = (root / "core/host/src/diagnostics.rs").read_text()
    diagnostics_match = re.search(r"const METHODS: &\[&str\] = &\[(.*?)\];", diagnostics, re.S)
    if not diagnostics_match:
        raise ValueError("Diagnostics METHODS declaration moved; update inventory extractor")
    return {
        "loopback": browser
        | swarm
        | {"hello"}
        | set(re.findall(r'"([A-Za-z][A-Za-z0-9_.:/-]*)"', loopback_match[1])),
        "local": local | swarm,
        "remote": browser
        | swarm
        | set(
            re.findall(
                r'"([A-Za-z][A-Za-z0-9_.:/-]*)"',
                match[1]
                + catalog_match[1]
                + deferred[1]
                + read_match[1]
                + upload_match[1]
                + workbench_match[1]
                + plugins_match[1]
                + bots_match[1]
                + diagnostics_match[1],
            )
        ),
        "remoteLegacy": set(re.findall(r'"([A-Za-z][A-Za-z0-9_.:/-]*)"', match[1])),
    }


def check_inventory(document, root):
    inventory = current_inventory(root)
    for method, lane in swarm_lanes(root).items():
        for transport in ("local", "loopback", "remote"):
            entry = document["x-current"][transport]["methods"].get(method, {})
            if entry.get("x-lane") != lane or entry.get("capability") != "swarmV1":
                raise ValueError(f"{transport}/{method}: Swarm lane or capability drift")
    browser = {method for method in inventory["remote"] if method.startswith("browser.")}
    for name in ("RemoteReady", "RemoteDescription", "LocalHelloResult"):
        methods = document["$defs"][name]["properties"]["browserMethods"]
        if set(methods["items"]["enum"]) != browser or methods["maxItems"] != len(browser):
            raise ValueError(f"{name} browser method inventory or bounds drift")
    for transport, actual in inventory.items():
        if transport == "remoteLegacy":
            declared = set(
                document["$defs"]["RemoteReady"]["properties"]["methods"]["items"]["enum"]
            )
            for name in ("RemoteReady", "RemoteDescription"):
                methods = document["$defs"][name]["properties"]["methods"]
                if (
                    set(methods["items"]["enum"]) != actual
                    or methods.get("minItems") != len(actual)
                    or methods.get("maxItems") != len(actual)
                ):
                    raise ValueError(
                        f"remoteLegacy {name} method inventory or bounds drift: "
                        f"missing={sorted(actual - set(methods['items']['enum']))}, "
                        f"stale={sorted(set(methods['items']['enum']) - actual)}"
                    )
        else:
            declared = set(document["x-current"][transport]["methods"])
        if actual != declared:
            raise ValueError(
                f"{transport} method inventory drift: missing={sorted(actual - declared)}, stale={sorted(declared - actual)}"
            )


def desktop_schema(document):
    """Project the legacy desktop provider surface, including its own schema digest.

    All other declarations follow the shared schema. The full protocol is emitted
    for Rust and client-ts, where the additional provider operations are consumed.
    """
    desktop = copy.deepcopy(document)
    defs = desktop["$defs"]
    for name in ("Draft", "Config", "Definition", "DiscoveryConnection"):
        fields = defs["WorkbenchProvider" + name]["properties"]
        for field in ("apiKeyHeader", "apiVersion"):
            del fields[field]
    for field in (
        "subtitle",
        "category",
        "iconId",
        "getKeyUrl",
        "keyless",
        "supportsMultiInstance",
    ):
        del defs["WorkbenchProviderDefinition"]["properties"][field]
    del defs["WorkbenchProviderStatus"]["properties"]["localSources"]
    for name in ("WorkbenchProviderReadParams", "NativeProvidersReadParams"):
        defs[name]["properties"]["operation"]["enum"].remove("detectLocal")
    commands = defs["WorkbenchProviderCommandParams"]
    commands["oneOf"] = [
        variant
        for variant in commands["oneOf"]
        if "localSource" not in variant["properties"] and "modelId" not in variant["properties"]
    ]
    for variant in defs["WorkbenchProviderValue"]["oneOf"]:
        if "networkRoute" in variant.get("properties", {}):
            del variant["properties"]["latencyMs"]
    return desktop


def schema_digest(document):
    return hashlib.sha256(
        json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


class Emitter:
    def __init__(self, document):
        self.defs = {
            name: copy.deepcopy(value)
            for name, value in document["$defs"].items()
            if not name.startswith("WorkbenchPrivate")
        }
        self.private_aliases = set()

        def collect(value):
            if isinstance(value, dict):
                reference = value.get("$ref", "")
                if reference.startswith("#/$defs/WorkbenchPrivate"):
                    self.private_aliases.add(reference[8:])
                for child in value.values():
                    collect(child)
            elif isinstance(value, list):
                for child in value:
                    collect(child)

        for value in self.defs.values():
            collect(value)
        for transport in ("local", "remote", "loopback"):
            for entry in document["x-current"][transport]["methods"].values():
                for kind in ("request", "result"):
                    if entry[kind].startswith("#/$defs/WorkbenchPrivate"):
                        self.private_aliases.add(entry[kind][8:])
        for name in self.private_aliases:
            self.defs[name] = {"x-opaque": True}

    def name_inline(self, value, name):
        if "$ref" in value:
            return value["$ref"][8:]
        if name in self.defs and self.defs[name] != value:
            raise ValueError(f"generated inline name collision: {name}")
        self.defs[name] = value
        return name

    def rust_type(self, value, name):
        if "$ref" in value:
            return value["$ref"][8:]
        if value.get("x-opaque"):
            return "serde_json::Value"
        if (
            "oneOf" in value
            or "anyOf" in value
            or value.get("type") == "object"
            or "enum" in value
            or isinstance(value.get("const"), str)
        ):
            return self.name_inline(value, name)
        if value["type"] == "array":
            if "prefixItems" in value:
                fields = [
                    self.rust_type(item, name + "Item" + str(index + 1))
                    for index, item in enumerate(value["prefixItems"])
                ]
                return "(" + ", ".join(fields) + ("," if len(fields) == 1 else "") + ")"
            return f"Vec<{self.rust_type(value['items'], name + 'Item')}>"
        return {
            "string": "String",
            "integer": "u64" if value.get("minimum", -1) >= 0 else "i64",
            "number": "f64",
            "boolean": "bool",
            "null": "()",
        }[value["type"]]

    def ts_type(self, value):
        if "allOf" in value:
            base = self.ts_type({k: v for k, v in value.items() if k != "allOf"})
            nested_groups = {}
            pair_groups = {}
            for item in value["allOf"]:
                excl = item["not"]
                a, b = excl["required"]
                if "properties" in excl:
                    nested_key, nested_rule = next(iter(excl["properties"].items()))
                    other = b if nested_key == a else a
                    sub = nested_rule["required"][0]
                    nested_groups.setdefault((nested_key, sub), []).append(other)
                else:
                    pair_groups.setdefault(a, []).append(b)
            clauses = []
            for (nested_key, sub), others in nested_groups.items():
                never_others = " ".join(f"{json.dumps(k)}?: never;" for k in sorted(set(others)))
                clauses.append(
                    f"({{ {never_others} }} | {{ {json.dumps(nested_key)}?: never; }} | {{ {json.dumps(nested_key)}: {{ {json.dumps(sub)}?: never; }}; }})"
                )
            bipartite = {}
            for left, rights in pair_groups.items():
                bipartite.setdefault(tuple(sorted(set(rights))), []).append(left)
            for rights, lefts in bipartite.items():
                never_left = " ".join(f"{json.dumps(k)}?: never;" for k in sorted(set(lefts)))
                never_right = " ".join(f"{json.dumps(k)}?: never;" for k in rights)
                clauses.append(f"({{ {never_left} }} | {{ {never_right} }})")
            return "(" + " & ".join([base, *clauses]) + ")"
        if "if" in value:
            guard = json.dumps(value["if"]["required"][0])
            if dep := boolean_dependency(value):
                base = self.ts_type({k: v for k, v in value.items() if k not in {"if", "then"}})
                field = json.dumps(dep[1])
                return (
                    f"({base} & ({{ {guard}?: false; }} | {{ {guard}: true; {field}: unknown; }}))"
                )
            field, rule = next(iter(value["then"]["properties"].items()))
            base = self.ts_type({k: v for k, v in value.items() if k not in {"if", "then"}})
            return f"({base} & ({{ {guard}?: never; }} | {{ {guard}: unknown; {json.dumps(field)}: {rule['const']}; }}))"
        if "$ref" in value:
            return value["$ref"][8:]
        if value.get("x-opaque"):
            return "JsonValue"
        if "const" in value:
            return json.dumps(value["const"], ensure_ascii=False)
        if "enum" in value:
            return " | ".join(json.dumps(item) for item in value["enum"])
        for union in ("oneOf", "anyOf"):
            if union in value:
                return " | ".join(self.ts_type(item) for item in value[union])
        kind = value["type"]
        if kind == "array":
            if "prefixItems" in value:
                return "[" + ", ".join(self.ts_type(item) for item in value["prefixItems"]) + "]"
            return f"Array<{self.ts_type(value['items'])}>"
        if kind == "object":
            required = value.get("required", [])
            fields = [
                f"{json.dumps(key)}{'' if key in required else '?'}: {self.ts_type(child)};"
                for key, child in value.get("properties", {}).items()
            ]
            extra = value.get("additionalProperties", True)
            if extra is not False:
                fields.append(
                    f"[key: string]: {self.ts_type(extra) if isinstance(extra, dict) and not fields else 'unknown'};"
                )
            return "{ " + " ".join(fields) + " }"
        return {
            "integer": "number",
            "number": "number",
            "string": "string",
            "boolean": "boolean",
            "null": "null",
        }[kind]

    def rust_definition(self, name, value):
        derive = "#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]"
        # 闭合对象的一对互斥字段拆成两个结构体，避免 serde 接受双回执。
        if (
            len(value.get("allOf", [])) == 1
            and value.get("additionalProperties") is False
            and set(value["allOf"][0]["not"]) == {"required"}
        ):
            left, right = value["allOf"][0]["not"]["required"]
            plain, watched = copy.deepcopy(value), copy.deepcopy(value)
            for variant, omit in ((plain, left), (watched, right)):
                del variant["allOf"], variant["properties"][omit]
            watched.setdefault("required", []).append(left)
            value = {"oneOf": [plain, watched]}
        if "oneOf" in value or "anyOf" in value:
            variants = value.get("oneOf", value.get("anyOf"))
            lines = [derive, "#[serde(untagged)]", f"pub enum {name} {{"]
            # 结构体分支间接存储；字符串和容器已在堆上，不再增加一层分配。
            for index, child in enumerate(variants):
                kind = self.rust_type(child, name + "Variant" + str(index + 1))
                scalar = kind in {"()", "bool", "i64", "u64", "f64", "String", "serde_json::Value"}
                if not scalar and not kind.startswith(("Vec<", "std::collections::")):
                    kind = f"Box<{kind}>"
                lines.append(f"    Variant{index + 1}({kind}),")
            return "\n".join(lines + ["}"])
        if "enum" in value or isinstance(value.get("const"), str):
            values = value.get("enum", [value.get("const")])
            lines = [derive, f"pub enum {name} {{"]
            for index, literal in enumerate(values):
                lines += [f"    #[serde(rename = {json.dumps(literal)})]", f"    Value{index + 1},"]
            return "\n".join(lines + ["}"])
        if value.get("type") != "object" or value.get("x-opaque"):
            return f"pub type {name} = {self.rust_type(value, name)};"
        lines = [
            "#[derive(Clone, serde::Serialize, serde::Deserialize)]"
            if value.get("x-sensitive")
            else derive
        ]
        extra = value.get("additionalProperties", True)
        if extra is False:
            lines.append("#[serde(deny_unknown_fields)]")
        lines.append(f"pub struct {name} {{")
        required = value.get("required", [])
        for key, child in value.get("properties", {}).items():
            typ = self.rust_type(child, name + "Field" + pascal(key))
            attrs = [f"rename = {json.dumps(key)}"]
            if key not in required:
                typ = f"Option<{typ}>"
                attrs += [
                    "default",
                    'skip_serializing_if = "Option::is_none"',
                    'deserialize_with = "deserialize_present"',
                ]
            lines += ["    #[serde(" + ", ".join(attrs) + ")]", f"    pub {snake(key)}: {typ},"]
        if extra is not False:
            typ = (
                self.rust_type(extra, name + "Extra")
                if isinstance(extra, dict)
                else "serde_json::Value"
            )
            lines += [
                "    #[serde(flatten)]",
                f"    pub additional_properties: std::collections::BTreeMap<String, {typ}>,",
            ]
        lines.append("}")
        if value.get("x-sensitive"):
            lines += [
                f"impl std::fmt::Debug for {name} {{",
                "    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {",
                f'        formatter.write_str("{name}([REDACTED])")',
                "    }",
                "}",
            ]
        return "\n".join(lines)

    def side_receipt_guard(self):
        # 仅展开创建回执可达的闭合对象，Core 快照内部仍由 Core 校验。
        def check(node, x):
            if "$ref" in node:
                return check(self.defs[node["$ref"][8:]], x)
            if node.get("format") == "uuid":
                uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
                pattern = f"(?:[0-9a-f]{{32}}|{uuid}|urn:uuid:{uuid}|[{{]{uuid}[}}])"
                return f"isStr({x}) && /^{pattern}$/i.test({x})"
            if "const" in node:
                return f"{x} === {json.dumps(node['const'])}"
            if "enum" in node:
                return f"typeof {x} === 'string' && {json.dumps(node['enum'])}.includes({x})"
            if node["type"] == "object":
                tests = [f"isRec({x})"]
                props = node.get("properties", {})
                if node.get("additionalProperties") is False:
                    tests.append(
                        f"Object.keys({x}).every(k => {json.dumps(list(props))}.includes(k))"
                    )
                for k, prop in props.items():
                    test = check(prop, f"{x}.{k}")
                    if k not in node.get("required", []):
                        test = f'!Object.hasOwn({x}, "{k}") || ({test})'
                    else:
                        test = f'Object.hasOwn({x}, "{k}") && ({test})'
                    tests.append(f"({test})")
                return " &&\n      ".join(tests)
            return {
                "string": f"isStr({x})",
                "integer": f"isInt({x})",
                "boolean": f"typeof {x} === 'boolean'",
            }[node["type"]]

        guard = check(self.defs["LoopbackSideCreateResult"], "v")
        return _SIDE_RECEIPT.replace("__SHAPE__", guard)

    def render(self, document):
        digest = schema_digest(document)
        header = f"// Generated by scripts/generate-host-protocol.py. Do not edit.\n// Schema SHA-256: {digest}\n// Structural types only; schema and runtime enforce scalar and semantic constraints.\n// Referenced private transport aliases retain JSON projections; their owning schemas remain exact.\n"
        rust = {}
        while set(self.defs) - set(rust):
            for name in sorted(set(self.defs) - set(rust)):
                rust[name] = self.rust_definition(name, self.defs[name])
        helper = "fn deserialize_present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>\nwhere D: serde::Deserializer<'de>, T: serde::Deserialize<'de> {\n    T::deserialize(deserializer).map(Some)\n}\n"
        limits = {
            "LOCAL_MAX_FRAME_BYTES": document["x-current"]["local"]["framing"]["maxFrameBytes"]
        }
        limits.update(
            {
                "REMOTE_" + snake(key).upper(): value
                for key, value in document["x-current"]["remote"]["limits"].items()
            }
        )
        constants = "\n".join(
            f"pub const {key}: u64 = {value};" for key, value in sorted(limits.items())
        )
        lanes = [
            "#[derive(Debug, Clone, Copy, PartialEq, Eq)]",
            "pub enum RemoteMethodLane { Control, Query, Mutation }",
            "pub const fn remote_method_lane(method: &str) -> Option<RemoteMethodLane> {",
            "    match method.as_bytes() {",
        ]
        for method, entry in sorted(document["x-current"]["remote"]["methods"].items()):
            lanes.append(
                f"        b{json.dumps(method)} => Some(RemoteMethodLane::{entry['x-lane'].title()}),"
            )
        lanes += ["        _ => None,", "    }", "}"]
        rust_output = (
            header
            + "\n"
            + constants
            + "\n\n"
            + "\n".join(lanes)
            + "\n\n"
            + helper
            + "\n"
            + "\n\n".join(rust[name] for name in sorted(rust))
            + "\n"
        )
        ts = [
            header,
            "export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };",
            "",
        ]
        ts += [f"export declare const {key}: {value};" for key, value in sorted(limits.items())]

        def declarations(schema):
            return [
                f"export type {name} = {self.ts_type(value)};"
                for name, value in sorted(schema["$defs"].items())
                if not name.startswith("WorkbenchPrivate")
            ]

        ts_prefix = ts
        ts = []
        ts += [
            "// Private transport projections remain JSON values; their finite owning schemas and runtime Core decoders enforce the full contract."
        ]
        ts += [f"export type {name} = JsonValue;" for name in sorted(self.private_aliases)]
        for transport in ("local", "remote", "loopback"):
            ts += ["", f"export interface {pascal(transport)}MethodMap {{"]
            for method, entry in sorted(document["x-current"][transport]["methods"].items()):
                ts.append(
                    f"  {json.dumps(method)}: {{ request: {entry['request'][8:]}; result: {entry['result'][8:]} }};"
                )
            ts.append("}")
        lanes_ts = ",\n".join(
            f"  {json.dumps(m)}: {json.dumps(e['x-lane'])}"
            for m, e in sorted(document["x-current"]["remote"]["methods"].items())
        )
        client_ts = [
            *ts_prefix[:3],
            f"export const HOST_PROTOCOL_SCHEMA_SHA256 = {json.dumps(digest)} as const;",
            *(f"export const {k} = {v} as const;" for k, v in sorted(limits.items())),
            'export type RemoteMethodLane = "control" | "query" | "mutation";',
            f"export const REMOTE_METHOD_LANES = {{\n{lanes_ts}\n}} as const satisfies Record<keyof RemoteMethodMap, RemoteMethodLane>;",
            "export const remoteMethodLane = (m: string): RemoteMethodLane | undefined => Object.hasOwn(REMOTE_METHOD_LANES, m) ? REMOTE_METHOD_LANES[m as keyof RemoteMethodMap] : undefined;",
            *declarations(document),
            *ts,
            "",
            _CLIENT_TS_RECEIPT_HELPERS,
            self.side_receipt_guard(),
        ]
        rust_output = subprocess.run(
            ["rustfmt", "--edition", "2024", "--emit", "stdout"],
            input=rust_output,
            text=True,
            capture_output=True,
            check=True,
        ).stdout
        desktop = desktop_schema(document)
        ts_prefix[0] = header.replace(digest, schema_digest(desktop))
        ts = ts_prefix + declarations(desktop) + ts
        return rust_output, "\n".join(ts) + "\n", "\n".join(client_ts) + "\n"


_SIDE_RECEIPT = """
type SideCreateExpectation = { requestId: string } & ({ watch?: false } | {
  watch: true; projectId: string; serviceGeneration: string; expectedGeneration: string; connectionId: string;
});
export function validateSideCreateReceipt(v: unknown, expected: SideCreateExpectation): LoopbackSideCreateResult {
  const fail = () => failUnknown("Invalid side.create receipt.", "RECEIPT_RESULT_INVALID", { commandId: expected.requestId, method: "side.create" });
  if (!(__SHAPE__) || v.requestId !== expected.requestId) throw fail();
  const w = v.watch;
  if (Number(Object.hasOwn(v, "watch")) + Number(Object.hasOwn(v, "watchError")) !== (expected.watch ? 1 : 0)) throw fail();
  if (w !== undefined && (!expected.watch || !isRec(w) || w.threadId !== v.threadId || w.projectId !== expected.projectId ||
      w.connectionId !== expected.connectionId || w.serviceGeneration !== expected.serviceGeneration || w.gatewayGeneration !== expected.expectedGeneration)) throw fail();
  return v as LoopbackSideCreateResult;
}"""


_CLIENT_TS_RECEIPT_HELPERS = """export interface HostReceiptError extends Error { code: "RECEIPT_RESULT_INVALID" | "ADMISSION_RESULT_INVALID"; submissionUnknown: true; outcome: { kind: "unconfirmed" }; recovery: { kind: "queryOriginal" }; commandId?: string; method?: string; }
export interface VerifiedDesktopCommandReceipt<T = Record<string, unknown>> { commandId: string; method: string; admissionState: "accepted"; submissionUnknown: false; receipt: T; }
export interface AdmissionReceipt extends Record<string, unknown> { thread?: Record<string, unknown> & { id: string }; turn?: (Record<string, unknown> & { id: string }) | null; threadId?: string; turnId?: string; requestId?: string; commandId?: string; queueItemId?: string | null; queueRevision?: number; configRevision?: number; accepted?: boolean; cleanupConfirmed?: boolean; }
export interface TaskCreateSummary extends Record<string, unknown> { id: string; revision: number; objective: string; mode: string; paused: boolean; cancelled: boolean; runs: unknown[]; }
const own = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined), isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0, isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null), isNeg = (o: Record<string, unknown>) => (own(o, "submissionUnknown") !== undefined && own(o, "submissionUnknown") !== false) || (own(o, "accepted") !== undefined && own(o, "accepted") !== true) || (own(o, "admissionState") !== undefined && own(o, "admissionState") !== "accepted");
const hasBody = (o: Record<string, unknown>, skip: string[] = []) => Object.keys(o).some((k) => !["requestId", "commandId", "submissionUnknown", "admissionState", ...skip].includes(k)), failUnknown = (msg: string, code: HostReceiptError["code"], extra?: { commandId?: string; method?: string }): HostReceiptError => Object.assign(new Error(msg), { code, submissionUnknown: true as const, outcome: { kind: "unconfirmed" as const }, recovery: { kind: "queryOriginal" as const }, ...extra });
// 保留 null/非字符串/冲突 ID，禁止静默忽略伪造或冲突的命令身份；校验 Core `summary(task)` 真实摘要。
export const declaredReceiptCommandIds = (raw: Record<string, unknown>, receipt?: Record<string, unknown>): unknown[] => [own(raw, "commandId"), own(raw, "requestId"), receipt ? own(receipt, "commandId") : undefined, receipt ? own(receipt, "requestId") : undefined].filter((v) => v !== undefined);
export const isTaskCreateSummary = (v: unknown): v is TaskCreateSummary => isRec(v) && isStr(own(v, "id")) && isInt(own(v, "revision")) && isStr(own(v, "objective")) && typeof own(v, "mode") === "string" && (own(v, "mode") as string).length > 0 && typeof own(v, "paused") === "boolean" && typeof own(v, "cancelled") === "boolean" && Array.isArray(own(v, "runs"));
export function validateDesktopCommandReceipt<T = Record<string, unknown>>(raw: unknown, commandId: string, method: string, preparedParams?: Record<string, unknown>): VerifiedDesktopCommandReceipt<T> {
  const fail = (m: string) => failUnknown(m, "RECEIPT_RESULT_INVALID", { commandId, method });
  if (!isRec(raw) || isNeg(raw)) throw fail("Desktop write outcome unknown.");
  const rec = own(raw, "receipt"), ids = declaredReceiptCommandIds(raw, isRec(rec) ? rec : undefined);
  if ((rec !== undefined && (!isRec(rec) || isNeg(rec))) || ids.some((v) => v !== commandId)) throw fail("Desktop write receipt invalid or identity mismatch.");
  const req = isRec(preparedParams) ? own(preparedParams, "request") : undefined;
  if (isRec(preparedParams) && own(preparedParams, "command") === "manage" && isRec(req) && own(req, "operation") === "taskCreate") {
    const c = rec ?? raw; if (!isTaskCreateSummary(c)) throw fail("Desktop taskCreate response lacks valid task summary.");
    return { commandId, method, admissionState: "accepted", submissionUnknown: false, receipt: c as T };
  }
  if (!ids.length || !(own(raw, "accepted") === true || (rec !== undefined && hasBody(rec)) || hasBody(raw, ["receipt"]))) throw fail("Desktop write lacks authoritative receipt body.");
  return { commandId, method, admissionState: "accepted", submissionUnknown: false, receipt: (rec ?? raw) as T };
}
export function validateAdmissionReceipt(v: unknown, expected?: { requestId?: string; threadId?: string }): AdmissionReceipt {
  const fail = (m: string) => failUnknown(m, "ADMISSION_RESULT_INVALID", expected?.requestId !== undefined ? { commandId: expected.requestId } : undefined), hasId = (x: unknown) => isRec(x) && typeof own(x, "id") === "string" && (own(x, "id") as string).length > 0;
  if (!isRec(v) || isNeg(v)) throw fail("Core admission outcome unconfirmed.");
  for (const k of ["threadId", "turnId", "requestId", "commandId"]) if (own(v, k) !== undefined && typeof own(v, k) !== "string") throw fail(`Invalid ${k}.`);
  const qid = own(v, "queueItemId"), thread = own(v, "thread"), turn = own(v, "turn");
  if ((qid !== undefined && qid !== null && typeof qid !== "string") || (thread !== undefined && !hasId(thread)) || (turn !== undefined && turn !== null && !hasId(turn))) throw fail("Invalid admission field.");
  for (const k of ["queueRevision", "configRevision"]) if (own(v, k) !== undefined && !isInt(own(v, k))) throw fail(`Invalid ${k}.`);
  for (const k of ["accepted", "cleanupConfirmed"]) if (own(v, k) !== undefined && typeof own(v, k) !== "boolean") throw fail(`Invalid ${k}.`);
  const tid = own(v, "threadId") as string | undefined, ntid = thread ? (own(thread as Record<string, unknown>, "id") as string) : undefined, uid = own(v, "turnId") as string | undefined, nuid = turn ? (own(turn as Record<string, unknown>, "id") as string) : undefined, rid = own(v, "requestId") as string | undefined, cid = own(v, "commandId") as string | undefined;
  if ((tid !== undefined && ntid !== undefined && tid !== ntid) || (uid !== undefined && nuid !== undefined && uid !== nuid) || (rid !== undefined && cid !== undefined && rid !== cid)) throw fail("Conflicting receipt IDs.");
  if (expected?.requestId !== undefined && (rid !== expected.requestId || (cid !== undefined && cid !== expected.requestId))) throw fail("requestId mismatch.");
  if (expected?.threadId !== undefined && (tid ?? ntid) !== expected.threadId) throw fail("threadId mismatch.");
  if (!["threadId", "turnId", "thread", "turn", "queueItemId", "queueRevision", "configRevision", "accepted", "cleanupConfirmed"].some((k) => own(v, k) !== undefined)) throw fail("Admission receipt lacks substantive outcome fields.");
  return v as AdmissionReceipt;
}
export function validateNativeMutationReceipt(v: unknown, expected?: { commandId?: string; method?: string }): NativeMutationReceipt {
  const fail = (m: string) => failUnknown(m, "RECEIPT_RESULT_INVALID", expected);
  if (!isRec(v)) throw fail("Native mutation receipt is not an object.");
  const cid = own(v, "commandId"), method = own(v, "method"), rec = own(v, "receipt");
  if (typeof cid !== "string" || !cid || typeof method !== "string" || !method || own(v, "submissionUnknown") !== false || own(v, "admissionState") !== "accepted" || isNeg(v)) throw fail("Native mutation receipt incomplete.");
  if ((expected?.commandId !== undefined && cid !== expected.commandId) || (expected?.method !== undefined && method !== expected.method)) throw fail("Native mutation receipt identity mismatch.");
  if ((rec !== undefined && (!isRec(rec) || isNeg(rec) || !hasBody(rec))) || declaredReceiptCommandIds(v, isRec(rec) ? rec : undefined).some((id) => id !== cid)) throw fail("Native mutation receipt payload invalid or identity conflict.");
  return v as unknown as NativeMutationReceipt;
}"""


def generate(root=ROOT, check=False):
    document = json.loads((root / SCHEMA).read_text())
    validate_schema(document, root)
    check_inventory(document, root)
    outputs = Emitter(document).render(document)
    for relative, content in zip(OUTPUTS, outputs):
        path = root / relative
        if check:
            if not path.exists() or path.read_text() != content:
                raise ValueError(
                    f"stale generated file: {relative}; run python3 scripts/generate-host-protocol.py"
                )
        else:
            if not path.exists() or path.read_text() != content:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content)
    return document


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        document = generate(check=args.check)
    except (ValueError, KeyError) as error:
        print(error, file=sys.stderr)
        return 1
    print(
        f"Host protocol {'checked' if args.check else 'generated'} ({len(document['x-current']['local']['methods'])} local, {len(document['x-current']['remote']['methods'])} remote methods)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
