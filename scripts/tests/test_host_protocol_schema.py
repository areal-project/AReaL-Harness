import copy
import importlib.util
import json
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import tomllib
import unittest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "host_protocol_generator", ROOT / "scripts/generate-host-protocol.py"
)
GEN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GEN)


class HostProtocolSchemaTests(unittest.TestCase):
    def test_native_workbench_has_no_retired_dependencies(self):
        self.assertFalse(
            (ROOT / "clients/gui/packages/workbench/assets/desktop-profile.json").exists()
        )
        retired = re.compile(
            r"backend-launch\.json|gui\.(?:registerSource|source)\b|desktop\.core\."
            r"|GUI_SOURCE_PENDING|workbenchSourceV1|backend\.credentialNames"
            r"|app\.asar/node_modules/@areal/workbench|source_registry"
        )
        roots = (
            "core/host/src",
            "core/protocol",
            "core/host-protocol",
            "clients/cli/src",
            "clients/gui/app/src",
            "clients/gui/packages",
            "clients/gui/renderer/src",
            "clients/nsh/ext",
            "schemas/areal-host-protocol-v1.json",
            "scripts/shared-host-schedule-smoke.mjs",
            "clients/gui/scripts/support/journey-fixture.mjs",
        )
        paths = subprocess.check_output(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", *roots],
            cwd=ROOT,
            text=True,
        ).splitlines()
        failures = []
        for path in paths:
            file = ROOT / path
            if not file.is_file() or file.suffix not in {
                ".rs",
                ".ts",
                ".tsx",
                ".json",
                ".js",
                ".mjs",
                ".cjs",
                ".toml",
            }:
                continue
            if path.startswith("core/host/src/workbench_cutover/"):
                continue
            if re.search(r"(?:/tests?/|(?:^|[/_.])tests?[_.])", path):
                continue
            for number, line in enumerate(file.read_text().splitlines(), 1):
                if match := retired.search(line):
                    failures.append(f"{path}:{number} {match.group()}")
        self.assertEqual(failures, [])

    @classmethod
    def setUpClass(cls):
        cls.schema = json.loads((ROOT / GEN.SCHEMA).read_text())

    def test_swarm_transport_inventory_and_lanes(self):
        lanes = {
            "mutation": "open update close member.spawn member.control member.send board.post",
            "query": "read board.list member.diff",
            "control": "subscribe unsubscribe",
        }
        expected = {
            f"swarm.{name}": lane for lane, names in lanes.items() for name in names.split()
        }
        legacy = self.schema["$defs"]["RemoteReady"]["properties"]["methods"]
        self.assertEqual((legacy["minItems"], legacy["maxItems"]), (26, 26))
        self.assertEqual(len(set(legacy["items"]["enum"])), 26)
        self.assertTrue(set(legacy["items"]["enum"]).isdisjoint(expected))
        for transport in ("local", "loopback", "remote"):
            current = self.schema["x-current"][transport]
            methods = {m: e for m, e in current["methods"].items() if m.startswith("swarm.")}
            self.assertEqual({m: e["x-lane"] for m, e in methods.items()}, expected, transport)
            self.assertEqual({e["capability"] for e in methods.values()}, {"swarmV1"})
            self.assertEqual(
                {m for m in current["events"] if m.startswith("swarm.")},
                {"swarm.updated", "swarm.board.posted", "swarm.member.stateChanged"},
            )
            changed = copy.deepcopy(self.schema)
            changed["x-current"][transport]["methods"]["swarm.subscribe"]["x-lane"] = "mutation"
            with self.assertRaisesRegex(ValueError, "Swarm lane or capability drift"):
                GEN.check_inventory(changed, ROOT)

    def test_remote_methods_require_a_known_lane(self):
        for lane in (None, "background", []):
            with self.subTest(lane=lane):
                changed = copy.deepcopy(self.schema)
                method = changed["x-current"]["remote"]["methods"]["turn.stop"]
                if lane is None:
                    del method["x-lane"]
                else:
                    method["x-lane"] = lane
                with self.assertRaisesRegex(ValueError, r"remote/turn\.stop: .*x-lane"):
                    GEN.validate_schema(changed)

    def test_loopback_and_native_advertisements_match_schema(self):
        src = ROOT / "core/host/src"
        current = self.schema["x-current"]
        defs = self.schema["$defs"]
        hello = defs["LoopbackHelloResult"]["properties"]

        def strings(file, name):
            source = (src / file).read_text()
            match = re.search(rf"const {name}: &\[&str\] = &\[(.*?)\];", source, re.S)
            self.assertIsNotNone(match, f"{file} {name} declaration moved")
            values = re.findall(r'"([^"]+)"', match[1])
            self.assertTrue(values, name)
            self.assertEqual(len(values), len(set(values)), name)
            return set(values)

        self.assertEqual(
            strings("server.rs", "NATIVE_METHODS"),
            {
                method
                for method, entry in current["local"]["methods"].items()
                if entry.get("capability") == "nativeDesktopV2"
            },
        )
        methods = strings("loopback.rs", "METHODS")
        self.assertFalse(methods - current["loopback"]["methods"].keys())
        # 可写握手还会按协商结果追加模型目录、浏览器和运行时方法。
        writes = (
            strings("loopback.rs", "WRITE_METHODS")
            | strings("swarm.rs", "WRITES")
            | strings("loopback.rs", "BROWSER_WRITES")
            | strings("gateway/session.rs", "CATALOG_METHODS")
            | strings("gateway/session.rs", "DEFERRED_METHODS")
            | {
                m
                for m in methods
                if m.startswith("browser.runtime.") and m != "browser.runtime.status"
            }
        )
        self.assertEqual(writes, set(hello["writeMethods"]["items"]["enum"]))
        self.assertFalse(
            writes - current["loopback"]["methods"].keys() - current["remote"]["methods"].keys()
        )

        settings = (src / "scoped_surface_settings.rs").read_text()
        reads = strings("scoped_surface_settings.rs", "READS")
        scoped = defs["ScopedSettingsReadRequest"]["properties"]["method"]["enum"]
        self.assertFalse(reads - writes - set(scoped))
        caps = current["loopback"]["scopedSettings"]
        page_lists = settings.split("let pages:", 1)[1].split(";", 1)[0]
        self.assertEqual(set(re.findall(r'"([^"]+)"', page_lists)), set(caps["pages"]))
        pairs = settings.split("const WRITES:", 1)[1].split("];", 1)[0]
        operations = re.findall(r'\("([^"]+)", "([^"]+)"\)', pairs)
        self.assertFalse({method for method, _ in operations} - writes)
        self.assertEqual(
            {f"{method}.{op}" for method, op in operations},
            set(caps["writableOps"]),
        )
        self.assertEqual(set(caps["methods"]), reads | {m for m, _ in operations})
        for method, entry in caps["methods"].items():
            request = defs[entry["request"].removeprefix("#/$defs/")]
            self.assertIn(entry["result"].removeprefix("#/$defs/"), defs)
            declared = request["properties"]["method"]
            self.assertIn(method, declared.get("enum", [declared.get("const")]))

    def test_control_operations_match_core_routes_and_fields(self):
        source = (ROOT / "core/host/src/gateway/controls.rs").read_text()
        dispatch = source.split("fn method(operation:", 1)[1].split("_ => return None", 1)[0]
        routes = dict(re.findall(r'"(\w+)"\s*=>\s*"([\w/]+)"', dispatch))
        validate = source.split("fn validate(", 1)[1].split("let fields: &[&str] =", 1)[1]
        arms = validate.split("_ => unreachable!()", 1)[0]
        allowed = {}
        # 按 Rust 匹配顺序取 GUI 写入时首个命中的分支，steer 的普通分支只允许文本。
        for names, fields in re.findall(
            r'("\w+"(?:\s*\|\s*"\w+")*)(?:\s+if gui_write)?\s*=>\s*&\[([^\]]*)\]', arms
        ):
            for name in re.findall(r'"(\w+)"', names):
                allowed.setdefault(name, set(re.findall(r'"(\w+)"', fields)))
        variants = self.schema["$defs"]["RemoteSessionControlParams"]["oneOf"]
        operations = {
            v["properties"]["operation"]["const"]: v["properties"]["values"]["properties"]
            for v in variants
        }
        self.assertEqual(routes.keys(), operations.keys())
        self.assertEqual(allowed.keys(), operations.keys())
        core = json.loads((ROOT / "schemas/areal-core-v1.json").read_text())["requests"]
        for op, values in operations.items():
            with self.subTest(operation=op):
                self.assertEqual(allowed[op], set(values))
                expected = {"configure": "areal/thread/configure", "steer": "turn/steer"}.get(op)
                if not expected:
                    group, action = re.fullmatch(r"(goal|queue)([A-Z]\w*)", op).groups()
                    expected = f"areal/{group}/{action.lower()}"
                self.assertEqual(routes[op], expected)
                request = core[expected]
                # 引导和队列编辑将消息内容转换为 Core 输入项，其余字段沿用原名。
                if op == "steer":
                    fields = {"threadId", "expectedTurnId", "input"}
                else:
                    fields = {"threadId", "requestId", "expectedRevision", *values}
                    if op == "queueUpdate":
                        fields.remove("text")
                        fields.add("input")
                    if op == "configure":
                        fields.add("resetModel")
                self.assertLessEqual(set(request["required"]), fields)
                self.assertLessEqual(fields, set(request["properties"]))

    def test_gateway_and_loopback_negotiated_capabilities(self):
        src = ROOT / "core/host/src"
        extensions = (src / "gateway/browser.rs").read_text().split("const EXTENSIONS:", 1)[1]
        groups = set(re.findall(r'"(browser\w+V\d+)"', extensions.split("];", 1)[0]))
        self.assertTrue(groups)
        constants = dict(
            re.findall(
                r'const (CAPABILITY_\w+): &str = "([^"]+)"',
                (src / "domains/mod.rs").read_text(),
            )
        )
        for file, name in (
            ("gateway/session.rs", "RemoteReady"),
            ("loopback.rs", "LoopbackHelloResult"),
        ):
            source = (src / file).read_text().split("#[cfg(test)]\nmod tests", 1)[0]
            capabilities = set(re.findall(r'"([A-Za-z]+V\d+|gui-[a-z]+-v\d+)"', source))
            for constant in re.findall(r"crate::domains::(CAPABILITY_\w+)", source):
                capabilities.add(constants[constant])
            # 仅声明原生父连接资格，不作为协商结果返回。
            capabilities.discard("browserNativeParentV1")
            declared = self.schema["$defs"][name]["properties"]["negotiatedCapabilities"]
            self.assertEqual(capabilities | groups, set(declared["items"]["enum"]), name)

    def test_current_inventory_matches_actual_dispatch_and_handshake(self):
        GEN.check_inventory(self.schema, ROOT)
        changed = copy.deepcopy(self.schema)
        changed["$defs"]["RemoteReady"]["properties"]["methods"]["items"]["enum"].remove(
            "session.create"
        )
        with self.assertRaisesRegex(ValueError, "remoteLegacy.*drift"):
            GEN.check_inventory(changed, ROOT)
        for name in ("RemoteReady", "RemoteDescription"):
            for bound in ("minItems", "maxItems"):
                changed = copy.deepcopy(self.schema)
                changed["$defs"][name]["properties"]["methods"][bound] -= 1
                with self.assertRaisesRegex(ValueError, f"remoteLegacy {name}.*bounds"):
                    GEN.check_inventory(changed, ROOT)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in (
                "server.rs",
                "subscription/host.rs",
                "swarm.rs",
                "gateway/session.rs",
                "gateway/shared_reads.rs",
                "gateway/uploads.rs",
                "workbench_route.rs",
                "plugins.rs",
                "bots.rs",
                "loopback.rs",
                "diagnostics.rs",
            ):
                target = root / "core/host/src" / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / "core/host/src" / name, target)
            source = root / "core/host/src/gateway/session.rs"
            source.write_text(
                source.read_text().replace(
                    '    "session.create",', '    "future.added2",\n    "session.create",', 1
                )
            )
            with self.assertRaisesRegex(ValueError, "future.added2"):
                GEN.check_inventory(self.schema, root)
            shutil.copyfile(ROOT / "core/host/src/gateway/session.rs", source)
            source = root / "core/host/src/server.rs"
            source.write_text(
                source.read_text().replace(
                    '            "host.status" => {',
                    '            "host.added2" => Ok(json!({})),\n            "host.status" => {',
                    1,
                )
            )
            with self.assertRaisesRegex(ValueError, "host.added2"):
                GEN.check_inventory(self.schema, root)
            shutil.copyfile(ROOT / "core/host/src/server.rs", source)
            source = root / "core/host/src/loopback.rs"
            source.write_text(
                re.sub(
                    r"(const METHODS: &\[&str\] = &\[)",
                    r'\1"loopback.added", ',
                    source.read_text(),
                    count=1,
                )
            )
            with self.assertRaisesRegex(ValueError, "loopback.added"):
                GEN.check_inventory(self.schema, root)
            shutil.copyfile(ROOT / "core/host/src/loopback.rs", source)

    def test_rust_output_is_the_host_protocol_crate_root(self):
        crate = Path("core/host-protocol")
        manifest = tomllib.loads((ROOT / crate / "Cargo.toml").read_text())
        self.assertEqual(manifest["package"]["name"], "areal-host-protocol")
        self.assertEqual(crate / manifest["lib"]["path"], GEN.OUTPUTS[0])

    def test_generator_is_deterministic_and_check_never_repairs_stale_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in (
                GEN.SCHEMA,
                Path("core/host/src/server.rs"),
                Path("core/host/src/loopback.rs"),
                Path("core/host/src/swarm.rs"),
                Path("core/host/src/diagnostics.rs"),
                Path("core/host/src/subscription/host.rs"),
                Path("core/host/src/gateway/session.rs"),
                Path("core/host/src/gateway/shared_reads.rs"),
                Path("core/host/src/gateway/uploads.rs"),
                Path("core/host/src/workbench_route.rs"),
                Path("core/host/src/plugins.rs"),
                Path("core/host/src/bots.rs"),
            ):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, target)
            shutil.copyfile(
                ROOT / "schemas/areal-core-v1.json", root / "schemas/areal-core-v1.json"
            )
            GEN.generate(root)
            original = [(root / name).read_bytes() for name in GEN.OUTPUTS]
            GEN.generate(root)
            self.assertEqual(original, [(root / name).read_bytes() for name in GEN.OUTPUTS])
            GEN.generate(root, check=True)
            changed = copy.deepcopy(self.schema)
            changed["$defs"]["LocalHelloParams"]["description"] = (
                "Schema-only edit must stale outputs."
            )
            (root / GEN.SCHEMA).write_text(json.dumps(changed))
            with self.assertRaisesRegex(ValueError, "stale generated file"):
                GEN.generate(root, check=True)
            self.assertEqual(original, [(root / name).read_bytes() for name in GEN.OUTPUTS])

    def test_unsupported_shapes_fail_instead_of_generating_wide_types(self):
        for shape in (
            {"allOf": [{"type": "string"}]},
            {"type": ["string", "null"]},
            {"$ref": "#/missing"},
            {"type": "object", "patternProperties": {".*": {"type": "string"}}},
            {"x-opaque": True, "description": "opaque", "x-source": "fixture", "if": {}},
            {"type": "object", "if": {"required": ["undeclared"]}, "then": {"properties": {}}},
            {
                "type": "object",
                "properties": {"id": {"type": "string"}, "count": {"type": "integer"}},
                "required": ["count"],
                "if": {"required": ["id"]},
                "then": {"properties": {"count": {"minimum": 1}}},
            },
            {
                "type": "array",
                "prefixItems": [{"type": "string"}],
                "items": True,
                "minItems": 1,
                "maxItems": 1,
            },
            {
                "type": "object",
                "properties": {"known": {"type": "string"}},
                "additionalProperties": {"type": "integer"},
            },
            {
                "type": "object",
                "properties": {"a": {"type": "string"}},
                "not": {"required": ["a"]},
            },
            {
                "type": "object",
                "properties": {"a": {"type": "string"}, "b": {"type": "string"}},
                "allOf": [{"required": ["a"]}],
            },
            {
                "type": "object",
                "properties": {"a": {"type": "string"}, "b": {"type": "string"}},
                "allOf": [{"not": {"required": ["a", "undeclared"]}}],
            },
        ):
            with self.subTest(shape=shape):
                changed = copy.deepcopy(self.schema)
                changed["$defs"]["Unsupported"] = shape
                with self.assertRaises(ValueError):
                    GEN.validate_schema(changed)

    def test_opacity_redaction_and_exclusions_negative_vectors(self):
        em = GEN.Emitter(self.schema)
        rs, dts, cts = em.render(self.schema)
        defs = self.schema["$defs"]
        self.assertTrue(em.private_aliases)
        for n in em.private_aliases:
            self.assertIn(f"pub type {n} = serde_json::Value;", rs)
            self.assertIn(f"export type {n} = JsonValue;", dts)
            self.assertIn(f"export type {n} = JsonValue;", cts)
            self.assertNotIn(f"pub struct {n} {{", rs)
        for n in defs:
            if n.startswith("WorkbenchPrivate") and n not in em.private_aliases:
                self.assertNotIn(f"export type {n} =", cts)
        leak = copy.deepcopy(self.schema)
        leak["$defs"]["PublicLeak"] = {"$ref": "urn:areal:core-protocol:v1#/requests/thread~1read"}
        with self.assertRaisesRegex(ValueError, "private-only"):
            GEN.validate_schema(leak)
        for n, d in defs.items():
            if d.get("x-sensitive") and d.get("type") == "object" and not n.startswith("Workbench"):
                self.assertIn(f'formatter.write_str("{n}([REDACTED])")', rs)
                pat = rf"#\[derive\([^]]*Debug[^]]*\)\][\s#\[^\n\]]*pub struct {n}\b"
                self.assertNotRegex(rs, pat)
        s = {"type": "string"}
        b = {"type": "object", "properties": {"x": s}, "required": ["x"]}
        nested = {"required": ["a", "b"], "properties": {"b": {"required": ["x"]}}}
        for props, excl, extra in (
            ({"a": s, "b": s}, {"required": ["a", "b"]}, {"required": ["a"]}),
            ({"a": s}, {"required": ["a", "a"]}, {}),
            ({"a": s, "b": b}, nested, {}),
        ):
            bad = copy.deepcopy(self.schema)
            bad["$defs"]["BadExclusion"] = {
                "type": "object",
                "properties": props,
                "allOf": [{"not": excl}],
                **extra,
            }
            with self.assertRaises(ValueError):
                GEN.validate_schema(bad)
        self.assertIn('"permissionPreset"?: never;', dts)
        self.assertIn('"permissionPreset"?: never;', cts)

    def test_examples_and_boundary_semantics_with_standard_json_schema_validator(self):
        script = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Ajv = require('ajv/dist/2020.js').default;
const schema = JSON.parse(fs.readFileSync('schemas/areal-host-protocol-v1.json', 'utf8'));
const ajv = new Ajv({strict:false, allErrors:true});
const hyphenatedUuid = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}';
const uuid = new RegExp(`^(?:[0-9a-fA-F]{32}|${hyphenatedUuid}|urn:uuid:${hyphenatedUuid}|\\{${hyphenatedUuid}\\})$`);
ajv.addFormat('uuid', {type:'string',validate:(value)=>uuid.exec(value)?.[0]===value});
ajv.addKeyword({keyword:'x-maxUtf8Bytes',type:'string',schemaType:'number',validate:(limit,value)=>Buffer.byteLength(value)<=limit});
require('./clients/gui/scripts/host-protocol-schema-registry.cjs').addHostProtocolSchemas(ajv, schema, JSON.parse(fs.readFileSync('schemas/areal-core-v1.json','utf8')));
const validate = (ref, value, expected = true) => {
  const validator = ajv.getSchema(schema.$id + ref);
  assert(validator, ref);
  assert.equal(validator(value), expected, ref + ': ' + ajv.errorsText(validator.errors));
};
for (const transport of ['local','remote','loopback']) {
  for (const [method, entry] of Object.entries(schema['x-current'][transport].methods)) {
    for (const kind of ['request','result']) {
      const def = schema.$defs[entry[kind].slice(8)];
      assert(def.examples?.length, `${transport} ${method} ${kind} has examples`);
      for (const example of def.examples) validate(entry[kind], example);
    }
    const request = structuredClone(schema.$defs[entry.request.slice(8)].examples[0]);
    request.extraEnvelopeField = true;
    validate(entry.request, request, false);
    delete request.extraEnvelopeField;
    delete request.params;
    validate(entry.request, request, false);
  }
}
const createRef = schema['x-current'].loopback.methods['side.create'].result;
const create = schema.$defs.NativeSideCreateRequest.examples[0].params;
const sideParams = '#/$defs/NativeSideCreateParams';
validate(sideParams, { ...create, watch: false });
validate(sideParams, { ...create, watch: true, serviceGeneration: 'service' });
for (const patch of [{ watch: true }, { watch: true, serviceGeneration: '' }, { watch: 1 }])
  validate(sideParams, { ...create, ...patch }, false);
const watch = schema.$defs.ConversationOpenResult.examples[0];
const child = { requestId: create.requestId, threadId: watch.threadId };
const watchError = { code: 'MAX_WATCHED' };
for (const result of [child, { ...child, watch }, { ...child, turnId: 'first', watchError }]) validate(createRef, result);
for (const result of [{}, { ...child, watch, watchError }, { ...child, watch: {} }, { ...child, threadId: '' },
  { ...child, requestId: 'invalid' }, { ...child, watchError: { code: 'other' } }, { ...child, extra: true }])
  validate(createRef, result, false);
const catalog = { revision: 1, data: [], customDeployment: false };
const skill = { id: 'fixture', revision: 'harness-1', name: 'Fixture', description: '' };
const builtin = { id: 'openai-skill-creator', revision: 'builtin-1' };
for (const transport of ['local', 'loopback']) {
  const { result } = schema['x-current'][transport].methods['resources.command'];
  validate(result, catalog);
  validate(result, { ...catalog, defaultSelection: [skill, builtin] });
  for (const invalid of [null, skill, [null], [{ ...skill, revision: 1 }], [{ ...skill, root: '/private' }],
                         [{ id: skill.id, revision: skill.revision }], [{ ...builtin, name: 'partial' }]]) {
    validate(result, { ...catalog, defaultSelection: invalid }, false);
  }
  validate(result, { ...catalog, extra: true }, false);
}
const scoped = schema['x-current'].loopback.scopedSettings.methods;
const providerList = { revision: 'r', providerRevision: 'r', defaultModel: null, data: [] };
validate(scoped['providers.read'].result, providerList);
validate(scoped['providers.read'].result, { ...providerList, credentialStates: {} }, false);
validate(schema['x-current'].remote.methods['providers.read'].result, providerList, false);
const pluginRead = { id: 'p', method: 'plugins.read', params: { sourceId: 'host', projectId: 'p', operation: 'mcp' } };
validate(scoped['plugins.read'].request, pluginRead);
validate(schema['x-current'].remote.methods['plugins.read'].request, pluginRead, false);
const sideClose = schema.$defs.NativeSideCloseRequest.examples[0];
validate('#/$defs/NativeSideCloseRequest', { ...sideClose, params: { ...sideClose.params, sourceThreadId: 'source' } }, false);
validate('#/$defs/LoopbackResponse', { version: 1, id: 'q', error: { code: 'CAPACITY_EXCEEDED', message: 'full', method: 'schedules.read', reason: 'queryQueueFull', submissionUnknown: false } });
const drain = schema.$defs.LocalProjectRuntimeDrainRequest.examples[0].params;
for (const field of ['requestId','projectId','expectedServiceGeneration','expectedRuntimeEpoch','strategy','timeoutMs']) {
  const missing = {...drain};
  delete missing[field];
  validate('#/$defs/LocalProjectRuntimeDrainParams', missing, false);
}
for (const invalid of [{strategy:'cancel'},{expectedRuntimeEpoch:''},{timeoutMs:0},{timeoutMs:60001}]) {
  validate('#/$defs/LocalProjectRuntimeDrainParams', {...drain,...invalid}, false);
}
for (const transport of ['remote','loopback']) {
  assert(!schema['x-current'][transport].methods['project.runtimeDrain']);
}
validate('#/$defs/HostStopReceipt', {...schema.$defs.LocalHostStopResult.examples[0],state:'partial'});
const nativeStatus = schema.$defs.BrowserNativeStatus.examples[0];
validate('#/$defs/LocalResponse', {version:1,id:'register',result:nativeStatus});
validate('#/$defs/LocalNotification', schema.$defs.BrowserNativeExec.examples[0]);
const canonicalUuid = '01234567-89ab-cdef-0123-456789abcdef';
const stopState = {hostId:canonicalUuid,generation:canonicalUuid,state:'attachable'};
for (const state of ['attachable','stopping','unsettled']) validate('#/$defs/LocalHostStopStateResult',{...stopState,state});
for (const override of [{projects:[]},{state:'other'},{hostId:'x'.repeat(37)},{generation:''}]) {
  validate('#/$defs/LocalHostStopStateResult',{...stopState,...override},false);
}
const managedResource = '#/$defs/WorkbenchManagedServerResult/properties/resources/items';
const preparation = {kind:'taskPreparation',state:'running',count:2};
validate(managedResource, {...preparation,futureExtension:true});
validate(managedResource, {...preparation,preparationId:canonicalUuid,count:1});
validate(managedResource, {...preparation,preparationId:canonicalUuid}, false);
validate(managedResource, {...preparation,preparationId:canonicalUuid.replaceAll('-',''),count:1}, false);
validate(managedResource, {...preparation,count:0}, false);
validate(managedResource, {kind:'hookWorkspace',state:'cleanupUnknown',threadId:'thread',turnId:'turn'});
validate('#/$defs/WorkbenchManagedServerResult/properties/unresolvedTools/items', {kind:'hook',threadId:'thread',invocationId:'hook'});
const projectStatus = {registration:{projectId:'project',workspace:'/isolated/project',dataDir:'/isolated/data',source:{kind:'cli'},defaultBinding:true},state:'stopped'};
validate('#/$defs/ProjectStatus', {...projectStatus,usesSharedModelConfig:true});
validate('#/$defs/ProjectStatus', {...projectStatus,usesSharedModelConfig:false});
validate('#/$defs/ProjectStatus', {...projectStatus,usesSharedModelConfig:'yes'}, false);
validate('#/$defs/ProjectStatus', {...projectStatus,unregisteredConfigState:true}, false);
const providerStatus = structuredClone(schema.$defs.WorkbenchProviderReadResult.examples[0]);
validate('#/$defs/WorkbenchProviderReadResult', {...providerStatus,credentialErrors:{provider:'storageLocked'}});
validate('#/$defs/WorkbenchProviderReadResult', {...providerStatus,credentialErrors:{provider:'arbitrary diagnostic'}}, false);
validate('#/$defs/WorkbenchProviderReadResult', {...providerStatus,unregisteredCredentialState:{}}, false);

const privateRead = {sourceId:'fixture',projectId:'project',lease:canonicalUuid,method:'thread/read',params:{threadId:'thread',includeTurns:true}};
validate('#/$defs/WorkbenchPrivateCoreRequestParams', privateRead);
validate('#/$defs/WorkbenchPrivateCoreRequestParams', {...privateRead,method:'arbitrary/execute'}, false);
validate('#/$defs/WorkbenchPrivateCoreRequestParams', {...privateRead,params:{...privateRead.params,unregistered:true}}, false);
const privateUpdate = {...privateRead,method:'areal/task/update',params:{taskId:'task',requestId:canonicalUuid,expectedRevision:1,scheduleV2:null}};
validate('#/$defs/WorkbenchPrivateCoreRequestParams', privateUpdate);
validate('#/$defs/WorkbenchPrivateCoreRequestParams', {...privateUpdate,params:{...privateUpdate.params,scheduleV2:{version:2}}}, false);
const explicitWorktreeProfile = {commandId:canonicalUuid,request:{sourceId:'host',operation:'worktreeOpen',projectId:'project',requestId:canonicalUuid,agentProfile:{id:'fixture',revision:'revision'}}};
validate('#/$defs/LocalWorktreeCommandParams', explicitWorktreeProfile);
validate('#/$defs/LocalWorktreeCommandParams', {...explicitWorktreeProfile,request:{...explicitWorktreeProfile.request,operation:'worktreeDelete'}}, false);
validate('#/$defs/LocalWorktreeCommandParams', {...explicitWorktreeProfile,request:{...explicitWorktreeProfile.request,agentProfile:{id:'',revision:'revision'}}}, false);
const settleWindow = {expectedGeneration:'current',ownerNonce:canonicalUuid,windowEpoch:1,clientInstanceId:canonicalUuid,projectId:'project'};
validate('#/$defs/NativeTerminalsSettleParams', settleWindow);
for(const field of ['ownerNonce','windowEpoch','clientInstanceId','projectId','expectedGeneration']){
 const missing={...settleWindow}; delete missing[field];
 validate('#/$defs/NativeTerminalsSettleParams', missing,false);
}
for(const extra of [{profile:'/private'},{sourceId:'other'},{windowEpoch:0},{call:'core.attach'}]){
 validate('#/$defs/NativeTerminalsSettleParams',{...settleWindow,...extra},false);
 validate('#/$defs/NativeTicketParams',{...settleWindow,origin:'areal-ui://app',...extra},false);
}
assert(!schema.$defs.LocalDesktopCoreCallParams);
const coreMedia = {sourceId:'fixture',projectId:'project',lease:canonicalUuid,threadId:'thread',turnId:'turn',itemId:'item',uri:'areal://blob/'+'a'.repeat(64),offset:0,length:65536};
validate('#/$defs/WorkbenchPrivateCoreMediaParams', coreMedia);
validate('#/$defs/WorkbenchPrivateCoreMediaParams', {...coreMedia,uri:'file:///private/arbitrary'}, false);
validate('#/$defs/WorkbenchPrivateCoreMediaParams', {...coreMedia,length:65537}, false);
const blobUpload = {sourceId:'fixture',projectId:'project',lease:canonicalUuid,threadId:'thread',operation:'upload',mime:'image/png',base64:'AA=='};
validate('#/$defs/WorkbenchPrivateCoreBlobParams', blobUpload);
validate('#/$defs/WorkbenchPrivateCoreBlobParams', {...blobUpload,callId:'call'}, false);
const blobSchema = '#/$defs/WorkbenchPrivateCoreBlobParams';
const callBlob = {...blobUpload, hostGeneration:'generation', callId:'a'.repeat(512)};
validate(blobSchema, callBlob);
validate(blobSchema, {...callBlob,callId:callBlob.callId+'b'}, false);
const scopedBlob = {...blobUpload,hostGeneration:'generation',turnId:'turn',itemId:'item'};
validate(blobSchema, scopedBlob);
for (const fields of [{callId:'x'}, {itemId:'x'.repeat(513)}, {itemId:''}, {itemId:7}, {itemId:null}, {turnId:''}, {hostGeneration:null}, {unknown:'value'}])
  validate(blobSchema, {...scopedBlob,...fields}, false);
for (const field of ['itemId','turnId','hostGeneration']) {
  const invalid = {...scopedBlob}; delete invalid[field]; validate(blobSchema, invalid, false);
}
validate(blobSchema, {...callBlob,callId:'x'.repeat(65536)}, false);
validate('#/$defs/WorkbenchPrivateWorkbenchUtilityParams', {operation:'feedbackSubmit',document:'a'.repeat(1048577)});
validate('#/$defs/WorkbenchPrivateWorkbenchUtilityParams', {operation:'modelsWrite',document:'a'.repeat(1048577)}, false);





for (const commandId of [canonicalUuid, canonicalUuid.toUpperCase(), canonicalUuid.replaceAll('-', ''), `urn:uuid:${canonicalUuid}`, `{${canonicalUuid}}`]) {
  validate('#/$defs/RemoteCommandReadParams', {commandId});
}
for (const commandId of ['', 'not-a-uuid', canonicalUuid + '\n', `URN:UUID:${canonicalUuid}`, `{${canonicalUuid.replaceAll('-', '')}}`, canonicalUuid.replace('f', 'g')]) {
  validate('#/$defs/RemoteCommandReadParams', {commandId}, false);
}
validate('#/$defs/RemoteModel', {providerId:null,modelId:'default'});
validate('#/$defs/RemoteModel', {providerId:'provider',modelId:'configured'});
validate('#/$defs/RemoteModel', {modelId:'missing-provider'}, false);
validate('#/$defs/RemoteModel', {providerId:7,modelId:'invalid-provider'}, false);
validate('#/$defs/RemoteModelSelection', {providerId:null,modelId:'default'}, false);
validate('#/$defs/SubscriptionAction', {kind:'begin',target:null});
validate('#/$defs/SubscriptionAction', {kind:'begin',target:{kind:'future',extra:1}});
validate('#/$defs/SubscriptionAction', {kind:'refreshCatalog',force:'ignored'});
validate('#/$defs/RemoteHello', {method:'hello',apiVersion:'areal.remote.v2',clientVersion:'test',displayName:'test',inviteSecret:null}, false);
validate('#/$defs/RemoteConfig', {enabled:null,deviceGrants:[null]});
validate('#/$defs/RemoteConfig', {deviceGrants:[{projectIds:3}]}, false);
const send = structuredClone(schema.$defs.RemoteSessionSendRequest.examples[0]);
send.params.text = '界'.repeat(21845) + 'a';
validate('#/$defs/RemoteSessionSendRequest', send);
send.params.text += 'b';
validate('#/$defs/RemoteSessionSendRequest', send, false);
send.params.text = 'hello'; send.params.enqueue = null;
validate('#/$defs/RemoteSessionSendRequest', send, false);
delete send.params.enqueue; send.context.unknown = true;
validate('#/$defs/RemoteSessionSendRequest', send, false);
validate('#/$defs/RemoteSessionSendParams', {threadId:'thread-1', expectedConfigRevision:0, text:'hello'});
validate('#/$defs/RemoteSessionSendParams', {creationCommandId:canonicalUuid, text:'hello'});
validate('#/$defs/RemoteSessionSendParams', {text:'missing-both-targets'}, false);
validate('#/$defs/RemoteSessionSendParams', {threadId:'thread-1', text:'missing-revision'}, false);
validate('#/$defs/RemoteSessionSendParams', {threadId:'thread-1', expectedConfigRevision:0, creationCommandId:canonicalUuid, text:'both-targets'}, false);
validate('#/$defs/RemoteSessionSendParams', {creationCommandId:canonicalUuid, expectedConfigRevision:0, text:'creation-with-revision'}, false);
const reviewCommentPart = {
  type: 'reviewComment',
  comment: {
    id: 'c1', path: 'a.rs', root: '/repo', scope: 'staged', ref: 'HEAD',
    token: 'tok', head: 'h', base: 'b', side: 'additions', start: 1, end: 1,
    snippet: 'let x = 1;', body: 'fix'
  }
};
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'hello'});
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'hello', conversationQuotes:[{text:'quote'}]});
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'hello', contextParts:[]});
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'', conversationQuotes:[{text:'quote'}]});
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'', mcpContent:[{type:'text', text:'block'}]});
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'', contextParts:[reviewCommentPart]});
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:''}, false);
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'   \t\n'}, false);
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'', contextParts:[]}, false);
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'   ', contextParts:[]}, false);
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'', conversationQuotes:[]}, false);
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'', mcpContent:[]}, false);
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'hello', attachments:[{type:'image', url:'areal://blob/abc'}]}, false);
validate('#/$defs/RemoteSessionCreateFirstMessage', {text:'hello', unknownField:true}, false);
validate('#/$defs/RemoteSessionCreateParams', {});
validate('#/$defs/RemoteSessionCreateParams', {firstMessage:{text:'hello'}});
validate('#/$defs/RemoteSessionCreateParams', {model:null, firstMessage:{text:'hello'}});
validate('#/$defs/RemoteSessionCreateParams', {firstMessage:{text:'hello', model:null}});
validate('#/$defs/RemoteSessionCreateParams', {model:{providerId:'p', modelId:'m'}, firstMessage:{text:'hello'}});
validate('#/$defs/RemoteSessionCreateParams', {worktree:{mode:'source'}, firstMessage:{text:'hello'}});
validate('#/$defs/RemoteSessionCreateParams', {worktree:{mode:'worktree', environmentId:'env-1'}, firstMessage:{text:'hello'}});
validate('#/$defs/RemoteSessionCreateParams', {permissionPreset:'ask', firstMessage:{text:'hello'}});
for (const invalidCreate of [
  {model:null, firstMessage:{text:'hello', model:null}},
  {model:{providerId:'p', modelId:'m'}, firstMessage:{text:'hello', model:null}},
  {model:null, firstMessage:{text:'hello', model:{providerId:'p', modelId:'m'}}},
  {model:{providerId:'p', modelId:'m'}, firstMessage:{text:'hello', model:{providerId:'p', modelId:'m'}}},
  {parameters:{reasoningEffort:'high'}, firstMessage:{text:'hello', parameters:{reasoningEffort:'low'}}},
  {options:{permissionPreset:'ask'}, firstMessage:{text:'hello', options:{permissionPreset:'ask'}}},
  {permissionPreset:'ask', firstMessage:{text:'hello', options:{permissionPreset:'ask'}}},
  {permissionPreset:'ask', worktree:{mode:'source'}, firstMessage:{text:'hello'}},
  {agentProfile:{id:'a', revision:'1'}, worktree:{mode:'source'}, firstMessage:{text:'hello'}},
  {permissionPreset:'ask', model:null},
  {worktree:{mode:'source', environmentId:'env-1'}, firstMessage:{text:'hello'}},
  {worktree:{environmentId:'env-1'}, firstMessage:{text:'hello'}},
  {worktree:{mode:'source'}, firstMessage:{text:'', contextParts:[]}},
]) {
  validate('#/$defs/RemoteSessionCreateParams', invalidCreate, false);
}
validate('#/$defs/WorkbenchDesktopCreateParams', {projectId:'p', requestId:canonicalUuid, model:null, firstMessage:{text:'hello'}});
validate('#/$defs/WorkbenchDesktopCreateParams', {projectId:'p', requestId:canonicalUuid, model:null, firstMessage:{text:'hello', model:null}}, false);
validate('#/$defs/WorkbenchDesktopCreateParams', {projectId:'p', requestId:canonicalUuid, worktree:{mode:'source', environmentId:'env-1'}, firstMessage:{text:'hello'}}, false);
const open = structuredClone(schema.$defs.RemoteSessionOpenRequest.examples[0]);
open.context.unknown = true;
validate('#/$defs/RemoteSessionOpenRequest', open);
validate('#/$defs/RemoteProjectListResult', {projects:[{projectId:'p',name:'p',connectionState:'offline',serviceGeneration:null}],nextCursor:null});
validate('#/$defs/RemoteProjectListResult', {projects:[{projectId:'p',name:'p',connectionState:'offline'}],nextCursor:null}, false);
const controls = schema.$defs.RemoteSessionControlParams.examples;
for (const value of controls) validate('#/$defs/RemoteSessionControlParams', value);
validate('#/$defs/RemoteSessionControlParams', {threadId:'t',operation:'queuePause',expectedRevision:0,values:{text:'wrong'}}, false);
validate('#/$defs/RemoteSessionControlParams', {threadId:'t',operation:'goalCreate',expectedRevision:0,values:{goalId:'wrong'}}, false);
validate('#/$defs/RemoteSessionControlParams', {threadId:'t',operation:'configure',expectedRevision:0,values:{model:null}});
validate('#/$defs/RemoteSessionControlParams', {threadId:'t',operation:'configure',expectedRevision:0,values:{}}, false);
const legacyMethods = schema.$defs.RemoteReady.properties.methods.items.enum;
for (const name of legacyMethods) assert(!/upload|shell\./.test(name));
assert(schema['x-current'].remote.methods['shell.subscribe']);
assert.deepEqual(schema.$defs.ProposalHelloParams.properties.grants.items.enum, ['observe','submit','approve','manage']);
validate('#/$defs/ConversationItemPatch', {id:'item-1', value:{id:'item-1', type:'message'}});
validate('#/$defs/ConversationItemPatch', {id:'item-1', textAppend:'delta'});
validate('#/$defs/ConversationItemPatch', {id:'item-1'}, false);
validate('#/$defs/ConversationItemPatch', {id:'item-1', value:{id:'item-1'}, textAppend:'delta'}, false);
"""
        subprocess.run(["node", "-e", script], cwd=ROOT, check=True)


if __name__ == "__main__":
    unittest.main()
