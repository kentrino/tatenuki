import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  alias,
  Container,
  defineContainer,
  inject,
  type DependenciesOf,
  type DependantsOf,
  type DependantsOfRecursive,
  type DependencyGraph,
  type Factory,
  type FullyDefinedContainer,
  type PartialFactories,
  type PartialSyncFactories,
  type PartialValues,
  type ResolvedContainer,
  type SyncFactory,
  type SyncKeys,
  type ValueOf,
} from "./index.ts";
import type { AsyncFactoryKeys } from "./type.ts";

type Definition = {
  config: string;
  logger: { log(message: string): void };
  repository: { find(): string };
  service: { run(): string };
  controller: { handle(): string };
};

const graph = {
  config: [],
  logger: ["config"],
  repository: ["config", "logger"],
  service: ["repository"],
  controller: ["service"],
} as const satisfies DependencyGraph<Definition>;

const deepGraph = {
  level0: [],
  level1: ["level0"],
  level2: ["level1"],
  level3: ["level2"],
  level4: ["level3"],
  level5: ["level4"],
  level6: ["level5"],
} as const satisfies DependencyGraph<Record<`level${0 | 1 | 2 | 3 | 4 | 5 | 6}`, unknown>>;

describe("dependency graph types", () => {
  it("describes every dependency key", () => {
    expectTypeOf(graph).toMatchTypeOf<DependencyGraph<Definition>>();
    expectTypeOf<DependencyGraph<Definition>["service"]>().toEqualTypeOf<
      readonly (keyof Definition)[]
    >();
  });

  it("finds direct dependants", () => {
    expectTypeOf<DependantsOf<typeof graph, "config">>().toEqualTypeOf<"logger" | "repository">();
    expectTypeOf<DependantsOf<typeof graph, "repository">>().toEqualTypeOf<"service">();
    expectTypeOf<DependantsOf<typeof graph, "controller">>().toEqualTypeOf<never>();
  });

  it("finds transitive dependants", () => {
    expectTypeOf<DependantsOfRecursive<typeof graph, "config">>().toEqualTypeOf<
      "logger" | "repository" | "service" | "controller"
    >();
    expectTypeOf<DependantsOfRecursive<typeof graph, "repository">>().toEqualTypeOf<
      "service" | "controller"
    >();
    expectTypeOf<DependantsOfRecursive<typeof graph, "controller">>().toEqualTypeOf<never>();
  });

  it("finds transitive dependants beyond four levels", () => {
    expectTypeOf<DependantsOfRecursive<typeof deepGraph, "level0">>().toEqualTypeOf<
      "level1" | "level2" | "level3" | "level4" | "level5" | "level6"
    >();
  });

  it("stops at already-seen keys in a cycle", () => {
    const cyclicGraph = {
      a: ["c"],
      b: ["a"],
      c: ["b"],
    } as const satisfies DependencyGraph<Record<"a" | "b" | "c", unknown>>;

    expectTypeOf<DependantsOfRecursive<typeof cyclicGraph, "a">>().toEqualTypeOf<"b" | "c">();
  });

  it("excludes self and transitive dependants from valid dependencies", () => {
    type AllowedDependencies = DependenciesOf<typeof graph, keyof Definition>;

    expectTypeOf<AllowedDependencies["config"]>().toEqualTypeOf<readonly never[]>();
    expectTypeOf<AllowedDependencies["repository"]>().toEqualTypeOf<
      readonly ("config" | "logger")[]
    >();
    expectTypeOf<AllowedDependencies["controller"]>().toEqualTypeOf<
      readonly ("config" | "logger" | "repository" | "service")[]
    >();
  });
});

describe("container value and factory types", () => {
  it("types a factory from the selected key and its dependencies", () => {
    type RepositoryFactory = Factory<Definition, typeof graph, "repository">;

    expectTypeOf<RepositoryFactory>().toEqualTypeOf<
      (
        dependencies: Pick<Definition, "config" | "logger">,
      ) => Definition["repository"] | Promise<Definition["repository"]>
    >();
  });

  it("selects values and factories by key", () => {
    type SelectedValues = PartialValues<Definition, "config" | "service">;
    type SelectedFactories = PartialFactories<Definition, typeof graph, "repository" | "service">;

    expectTypeOf<keyof SelectedValues>().toEqualTypeOf<"config" | "service">();
    expectTypeOf<SelectedValues["config"]>().toEqualTypeOf<string>();
    expectTypeOf<SelectedValues["service"]>().toEqualTypeOf<Definition["service"]>();
    expectTypeOf<keyof SelectedFactories>().toEqualTypeOf<"repository" | "service">();
    expectTypeOf<SelectedFactories["repository"]>().toEqualTypeOf<
      Factory<Definition, typeof graph, "repository">
    >();
    expectTypeOf<SelectedFactories["service"]>().toEqualTypeOf<
      Factory<Definition, typeof graph, "service">
    >();
  });

  it("selects graph entries that do not require dependencies", () => {
    expectTypeOf<ValueOf<Definition, typeof graph>>().toEqualTypeOf<Pick<Definition, "config">>();
  });

  it("types synchronous factories and public container interfaces", () => {
    type RepositorySyncFactory = SyncFactory<Definition, typeof graph, "repository">;
    type SelectedSyncFactories = PartialSyncFactories<
      Definition,
      typeof graph,
      "repository" | "service"
    >;

    expectTypeOf<RepositorySyncFactory>().toEqualTypeOf<
      (dependencies: Pick<Definition, "config" | "logger">) => Definition["repository"]
    >();
    expectTypeOf<RepositorySyncFactory>().toMatchTypeOf<
      Factory<Definition, typeof graph, "repository">
    >();
    expectTypeOf<SelectedSyncFactories["repository"]>().toEqualTypeOf<RepositorySyncFactory>();
    expectTypeOf<Parameters<FullyDefinedContainer<Definition>["getSync"]>>().toEqualTypeOf<
      [key: never]
    >();
    expectTypeOf<
      ReturnType<FullyDefinedContainer<Definition, keyof Definition>["getSync"]>
    >().toEqualTypeOf<Definition[keyof Definition]>();
    expectTypeOf<
      ReturnType<FullyDefinedContainer<Definition, keyof Definition>["resolveAllSync"]>
    >().toEqualTypeOf<ResolvedContainer<Definition>>();
    expectTypeOf<FullyDefinedContainer<Definition, keyof Definition>>().toMatchTypeOf<
      FullyDefinedContainer<Definition>
    >();
    expectTypeOf<FullyDefinedContainer<Definition, "config" | "logger">>().toMatchTypeOf<
      FullyDefinedContainer<Definition>
    >();
  });
});

describe("type-level sync key tracking", () => {
  it("computes SyncKeys from AsyncKeys and transitive dependants", () => {
    expectTypeOf<SyncKeys<Definition, typeof graph>>().toEqualTypeOf<keyof Definition>();
    expectTypeOf<SyncKeys<Definition, typeof graph, "repository">>().toEqualTypeOf<
      "config" | "logger"
    >();
    expectTypeOf<SyncKeys<Definition, typeof graph, "config">>().toEqualTypeOf<never>();
    expectTypeOf<SyncKeys<Definition, typeof graph, "controller">>().toEqualTypeOf<
      "config" | "logger" | "repository" | "service"
    >();
  });

  it("preserves contextual typing and enables all sync APIs when all factories are synchronous", () => {
    class ServiceImpl {
      readonly repository: Definition["repository"];
      constructor({ repository }: Pick<Definition, "repository">) {
        this.repository = repository;
      }
      run(): string {
        return this.repository.find();
      }
    }

    function createHandler(
      { service }: Pick<Definition, "service">,
      prefix: string,
    ): Promise<string> {
      return Promise.resolve(`${prefix}:${service.run()}`);
    }

    type ExtendedDefinition = Definition & {
      aliasedLogger: Definition["logger"];
      asyncCallHandler: (prefix: string) => Promise<string>;
    };

    const extendedGraph = {
      ...graph,
      aliasedLogger: ["logger"],
      asyncCallHandler: ["service"],
    } as const satisfies DependencyGraph<ExtendedDefinition>;

    const builder = defineContainer<ExtendedDefinition>()
      .graph(extendedGraph)
      .factories({
        logger: ({ config }) => ({
          log(message) {
            void config;
            void message;
          },
        }),
        aliasedLogger: alias("logger"),
        repository: ({ config, logger }) => ({
          find() {
            logger.log(config);
            return config;
          },
        }),
        service: inject(ServiceImpl),
        controller: ({ service }) => ({ handle: () => service.run() }),
        asyncCallHandler: inject(createHandler),
      });

    const eager = builder.resolveSync({ config: "ok" });
    expectTypeOf(eager).toEqualTypeOf<ExtendedDefinition>();

    const container = builder.build({ config: "ok" });
    expectTypeOf(container).toEqualTypeOf<
      FullyDefinedContainer<ExtendedDefinition, keyof ExtendedDefinition>
    >();
    expectTypeOf(container).toMatchTypeOf<Disposable>();
    expectTypeOf(container.getSync("controller")).toEqualTypeOf<Definition["controller"]>();
    expectTypeOf(container.getSync("aliasedLogger")).toEqualTypeOf<Definition["logger"]>();
    expectTypeOf(container.getSync("asyncCallHandler")).toEqualTypeOf<
      (prefix: string) => Promise<string>
    >();

    const resolved = container.resolveAllSync();
    expectTypeOf(resolved).toEqualTypeOf<ResolvedContainer<ExtendedDefinition>>();
    expectTypeOf(resolved).toMatchTypeOf<Disposable>();
  });

  it("restricts getSync to sync subgraphs and disables whole-container sync APIs when mixed", () => {
    type MixedDefinition = {
      config: string;
      logger: { log(message: string): void };
      db: { query(): string };
      primaryDb: { query(): string };
      repository: { find(): string };
      healthCheck: () => string;
    };

    const mixedGraph = {
      config: [],
      logger: ["config"],
      db: ["config", "logger"],
      primaryDb: ["db"],
      repository: ["primaryDb", "logger"],
      healthCheck: ["logger"],
    } as const satisfies DependencyGraph<MixedDefinition>;

    const builder = defineContainer<MixedDefinition>()
      .graph(mixedGraph)
      .factories({
        logger: ({ config }) => ({
          log(message) {
            void config;
            void message;
          },
        }),
        db: async ({ config }) => ({ query: () => config }),
        primaryDb: alias("db"),
        repository: ({ primaryDb }) => ({ find: () => primaryDb.query() }),
        healthCheck:
          ({ logger }) =>
          () => {
            logger.log("ok");
            return "ok";
          },
      });

    // @ts-expect-error mixed builder cannot resolveSync eagerly
    void (() => builder.resolveSync({ config: "x" }));

    const container = builder.build({ config: "x" });
    expectTypeOf(container).toEqualTypeOf<
      FullyDefinedContainer<MixedDefinition, "config" | "logger" | "healthCheck">
    >();

    expectTypeOf(container.getSync("config")).toEqualTypeOf<string>();
    expectTypeOf(container.getSync("logger")).toEqualTypeOf<MixedDefinition["logger"]>();
    expectTypeOf(container.getSync("healthCheck")).toEqualTypeOf<() => string>();

    // @ts-expect-error direct async factory is excluded
    void (() => container.getSync("db"));
    // @ts-expect-error alias of async factory is excluded via dependency graph
    void (() => container.getSync("primaryDb"));
    // @ts-expect-error transitive dependant of async factory is excluded
    void (() => container.getSync("repository"));
    // @ts-expect-error mixed container cannot resolveAllSync
    void (() => container.resolveAllSync());
    // @ts-expect-error mixed container cannot disposeSync
    void (() => container.disposeSync());
    void (() => {
      // @ts-expect-error mixed container cannot be used with synchronous `using`
      using _disposable = container;
      void _disposable;
    });
  });

  it("rejects excess keys, undefined factories, and undeclared dependencies in factories()", () => {
    const base = defineContainer<Definition>().graph(graph);

    base.factories({
      // @ts-expect-error unknown key must be rejected
      extraKey: () => 123,
    });

    base.factories({
      // @ts-expect-error undefined factory must be rejected
      logger: undefined,
    });

    base.factories({
      // @ts-expect-error repository is not in logger's declared dependencies
      logger: ({ config, repository }) => {
        void config;
        void repository;
        return { log() {} };
      },
    });
  });

  it("updates AsyncKeys accurately across chained factory() calls and factory replacements", () => {
    const step1 = defineContainer<Definition>()
      .graph(graph)
      .factory({
        logger: ({ config }) => ({ log: () => void config }),
        repository: async ({ config }) => ({ find: () => config }),
      })
      .factory({
        service: ({ repository }) => ({ run: () => repository.find() }),
        controller: ({ service }) => ({ handle: () => service.run() }),
      });

    const mixedContainer = step1.build({ config: "v" });
    expectTypeOf(mixedContainer).toEqualTypeOf<
      FullyDefinedContainer<Definition, "config" | "logger">
    >();

    const replacedWithSync = step1
      .factory({
        repository: ({ config }) => ({ find: () => config }),
      })
      .build({ config: "v" });
    expectTypeOf(replacedWithSync).toEqualTypeOf<
      FullyDefinedContainer<Definition, keyof Definition>
    >();

    const replacedWithAsync = defineContainer<Definition>()
      .graph(graph)
      .factory({
        logger: ({ config }) => ({ log: () => void config }),
        repository: ({ config }) => ({ find: () => config }),
        service: ({ repository }) => ({ run: () => repository.find() }),
        controller: ({ service }) => ({ handle: () => service.run() }),
      })
      .factory({
        service: async ({ repository }) => ({ run: () => repository.find() }),
      })
      .build({ config: "v" });
    expectTypeOf(replacedWithAsync).toEqualTypeOf<
      FullyDefinedContainer<Definition, "config" | "logger" | "repository">
    >();
  });

  it("falls back conservatively to async for union returns, overrides, widened graphs, Promise values, and any", () => {
    // 1. T[K] | Promise<T[K]> union return type & override()
    const maybeAsyncBuilder = defineContainer<{ base: string; derived: string }>()
      .graph({ base: [], derived: ["base"] })
      .factories({
        base: (): string | Promise<string> => "sync-at-runtime",
        derived: ({ base }) => base,
      })
      .override({ base: "overridden" });

    const maybeAsyncContainer = maybeAsyncBuilder.build({});
    expectTypeOf(maybeAsyncContainer).toEqualTypeOf<
      FullyDefinedContainer<{ base: string; derived: string }, never>
    >();

    // 2. Non-literal / widened dependency arrays
    expectTypeOf<SyncKeys<Definition, DependencyGraph<Definition>>>().toEqualTypeOf<
      keyof Definition
    >();
    expectTypeOf<
      SyncKeys<Definition, DependencyGraph<Definition>, "controller">
    >().toEqualTypeOf<never>();

    const widenedControllerGraph = {
      config: [],
      logger: [],
      repository: [],
      service: [],
      controller: ["service"] as readonly ("config" | "service")[],
    };
    const allSyncWidened = defineContainer<Definition>()
      .graph(widenedControllerGraph)
      .factories({
        logger: () => ({ log() {} }),
        repository: () => ({ find: () => "" }),
        service: () => ({ run: () => "" }),
        controller: () => ({ handle: () => "" }),
      })
      .build({ config: "x" });
    expectTypeOf(allSyncWidened).toEqualTypeOf<
      FullyDefinedContainer<Definition, keyof Definition>
    >();

    const asyncConfigWidened = defineContainer<Definition>()
      .graph(widenedControllerGraph)
      .factories({
        config: async () => "x",
        logger: () => ({ log() {} }),
        repository: () => ({ find: () => "" }),
        service: () => ({ run: () => "" }),
        controller: () => ({ handle: () => "" }),
      })
      .build({});
    expectTypeOf(asyncConfigWidened).toEqualTypeOf<
      FullyDefinedContainer<Definition, "logger" | "repository" | "service">
    >();

    // 3. T[K] itself is Promise<X> or factory returns `any`
    // oxlint-disable-next-line typescript/no-explicit-any
    const anyFactory = (): any => "untyped";
    type EdgeValues = {
      promiseVal: Promise<string>;
      anyVal: string;
      cleanVal: number;
    };
    const edgeGraph = {
      promiseVal: [],
      anyVal: [],
      cleanVal: [],
    } as const satisfies DependencyGraph<EdgeValues>;
    const edgeFactories = {
      promiseVal: () => Promise.resolve("p"),
      anyVal: anyFactory,
      cleanVal: () => 42,
    };
    expectTypeOf<
      AsyncFactoryKeys<EdgeValues, typeof edgeGraph, typeof edgeFactories>
    >().toEqualTypeOf<"promiseVal" | "anyVal">();

    const edgeContainer = new Container<EdgeValues, typeof edgeGraph>(edgeGraph)
      .factory(edgeFactories)
      .value({});
    expectTypeOf(edgeContainer).toEqualTypeOf<FullyDefinedContainer<EdgeValues, "cleanVal">>();
    const syncFactories = {
      logger: () => ({ log: () => undefined }),
      repository: () => ({ find: () => "item" }),
      service: () => ({ run: () => "done" }),
      controller: () => ({ handle: () => "ok" }),
    } satisfies PartialSyncFactories<
      Definition,
      typeof graph,
      "logger" | "repository" | "service" | "controller"
    >;
    const fromPartialSyncFactories = defineContainer<Definition>()
      .graph(graph)
      .factories(syncFactories)
      .build({ config: "ok" });
    expectTypeOf(fromPartialSyncFactories).toEqualTypeOf<
      FullyDefinedContainer<Definition, keyof Definition>
    >();
  });

  it("allows getSync and resolveAllSync for sync-constructed AsyncDisposable while rejecting sync disposal", () => {
    type ResourceValues = {
      syncRes: Disposable;
      asyncRes: AsyncDisposable;
    };
    const resourceContainer = defineContainer<ResourceValues>()
      .graph({ syncRes: [], asyncRes: ["syncRes"] })
      .factories({
        syncRes: () => ({ [Symbol.dispose]() {} }),
        asyncRes: () => ({ async [Symbol.asyncDispose]() {} }),
      })
      .build({});

    expectTypeOf(resourceContainer.getSync("asyncRes")).toEqualTypeOf<AsyncDisposable>();
    const resolved = resourceContainer.resolveAllSync();
    expectTypeOf(resolved).toEqualTypeOf<ResolvedContainer<ResourceValues>>();

    // @ts-expect-error AsyncDisposable container cannot be disposed synchronously
    void (() => resourceContainer.disposeSync());
    // @ts-expect-error AsyncDisposable ResolvedContainer cannot be disposed synchronously
    void (() => resolved.disposeSync());
    void (() => {
      // @ts-expect-error AsyncDisposable container cannot be used with synchronous `using`
      using _c = resourceContainer;
      // @ts-expect-error AsyncDisposable ResolvedContainer cannot be used with synchronous `using`
      using _r = resolved;
      void _c;
      void _r;
    });

    const unionDisposableContainer = defineContainer<{
      resource: Disposable | AsyncDisposable;
    }>()
      .graph({ resource: [] })
      .factories({
        resource: () => ({ [Symbol.dispose]() {} }),
      })
      .build({});
    // @ts-expect-error union containing AsyncDisposable cannot disposeSync
    void (() => unionDisposableContainer.disposeSync());

    const optionalAsyncDisposableContainer = defineContainer<{
      resource?: AsyncDisposable;
    }>()
      .graph({ resource: [] })
      .factories({
        resource: () => undefined,
      })
      .build({});
    // @ts-expect-error optional AsyncDisposable cannot disposeSync
    void (() => optionalAsyncDisposableContainer.disposeSync());
    void (() => {
      // @ts-expect-error union containing AsyncDisposable cannot be used with `using`
      using _u = unionDisposableContainer;
      // @ts-expect-error optional AsyncDisposable cannot be used with `using`
      using _o = optionalAsyncDisposableContainer;
      void _u;
      void _o;
    });
  });
});
