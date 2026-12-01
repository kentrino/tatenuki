# tatenuki

`tatenuki` is a small, typed dependency-injection container for composition
roots. Define the dependency graph once, register factories, and provide the
remaining values when building a container.

```sh
npm install tatenuki
```

```ts
import { alias, defineContainer, inject, type DependencyGraph, type ValueOf } from "tatenuki";
```

## Define a container

```ts
import {
  defineContainer,
  inject,
  type DependencyGraph,
  type FullyDefinedContainer,
  type ValueOf,
} from "tatenuki";

class ApiClient {
  readonly dependencies: { apiUrl: string };

  constructor(dependencies: { apiUrl: string }) {
    this.dependencies = dependencies;
  }
}

class TodoService {
  readonly dependencies: { apiClient: ApiClient };

  constructor(dependencies: { apiClient: ApiClient }) {
    this.dependencies = dependencies;
  }
}

type Definition = {
  apiUrl: string;
  apiClient: ApiClient;
  todoService: TodoService;
};

const dependencies = {
  apiUrl: [],
  apiClient: ["apiUrl"],
  todoService: ["apiClient"],
} as const satisfies DependencyGraph<Definition>;

const builder = defineContainer<Definition>()
  .graph(dependencies)
  .factories({
    apiClient: inject(ApiClient),
    todoService: inject(TodoService),
  });

export function createContainer(
  values: ValueOf<Definition, typeof dependencies>,
): FullyDefinedContainer<Definition, keyof Definition> {
  return builder.build(values);
}
```

`defineContainer<Definition>()` fixes the value types first. The following
`graph()` call can then infer the graph's literal type, so it does not need to be
repeated as an explicit generic argument.

Keep container construction in an entrypoint. Domain, application, and adapter
code should continue to receive explicit dependencies rather than importing the
container.

## Inject classes and functions

`inject()` adapts a class whose constructor takes a dependency object into a
container factory, as shown above. It can also adapt a function whose first
argument is a dependency object:

```ts
type HttpClient = {
  get<T>(path: string): Promise<T>;
};
type User = {
  id: string;
};

function findUser({ httpClient }: { httpClient: HttpClient }, userId: string) {
  return httpClient.get<User>(`/users/${userId}`);
}

type FindUser = (userId: string) => Promise<User>;

type Definition = {
  httpClient: HttpClient;
  findUser: FindUser;
};

const dependencies = {
  httpClient: [],
  findUser: ["httpClient"],
} as const satisfies DependencyGraph<Definition>;

const container = defineContainer<Definition>()
  .graph(dependencies)
  .factories({ findUser: inject(findUser) })
  .build({ httpClient });

const findUserWithDependencies = await container.get("findUser");
const user = await findUserWithDependencies("user-id");
```

The resulting function preserves all arguments after the dependency object and
the original return type, including promises. This keeps dependencies explicit
in the function definition without requiring callers to pass them repeatedly.

## Alias an existing dependency

Use `alias()` to expose an already resolved dependency under another key without
creating a new instance:

```ts
type Definition = {
  apiClient: ApiClient;
  primaryApiClient: ApiClient;
};

const dependencies = {
  apiClient: [],
  primaryApiClient: ["apiClient"],
} as const satisfies DependencyGraph<Definition>;

const container = defineContainer<Definition>()
  .graph(dependencies)
  .factories({ primaryApiClient: alias("apiClient") })
  .build({ apiClient });
```

The alias key must list its source key in the dependency graph. This expresses
the dependency and ensures the source is resolved before the alias factory runs.
Both keys resolve to the same value.

## Override values in tests

Call `override()` before `build()` or `resolve()` to replace selected
dependencies at runtime:

```ts
const container = builder
  .override({ apiClient: fakeApiClient })
  .build({ apiUrl: "https://api.example.com" });
```

Overrides take precedence over both registered factories and values passed to
`build()` or `resolve()`. They do not change type-level factory tracking, so
`build()` still requires the same values it required before `override()` was
called. Each call returns a new builder and does not affect containers built
from the original.

## Lazy resolution

Calling `build()` creates a `FullyDefinedContainer<Definition, Sync>`, where
`Sync` tracks the keys whose entire transitive dependency subgraph is
synchronous. `get()` resolves only the requested dependency and its transitive
dependencies. Resolved values are cached within that container.

```ts
const container = createContainer({ apiUrl: "https://api.example.com" });
const todoService = await container.get("todoService");
```

When every factory in the requested subgraph is synchronous, `getSync()` accepts
that key at compile time and resolves it without creating promises, even when
unrelated branches of the container use async factories:

```ts
const container = createContainer({ apiUrl: "https://api.example.com" });
const todoService = container.getSync("todoService");
```

Concurrent requests in the same container share pending factory work. Separate
containers keep their resolved values and pending factories isolated, even when
created from the same values object.

## Full resolution

Call `resolveAll()` (or `resolveAllSync()` when every key in the container is
synchronous) on a built container to eagerly initialize the graph and obtain a
`ResolvedContainer<Definition>` with synchronous `get()` and shared resource
disposal:

```ts
const resolved = createContainer({ apiUrl: "https://api.example.com" }).resolveAllSync();
const todoService = resolved.get("todoService");
```

Call `resolve()` (or `resolveSync()` when every factory is synchronous) instead
of `build()` to initialize and return the plain values object directly:

```ts
const resolved = await defineContainer<Definition>()
  .graph(dependencies)
  .factories({
    apiClient: inject(ApiClient),
    todoService: inject(TodoService),
  })
  .resolve({ apiUrl: "https://api.example.com" });

resolved.todoService;
```

Factories may be synchronous or asynchronous. Resolution fails when a factory is
missing or when a circular dependency is encountered. Synchronous entrypoints
(`getSync()`, `resolveAllSync()`, `resolveSync()`, `disposeSync()`, and `using`)
are restricted at the type level to synchronous subgraphs and resources without
`AsyncDisposable`, while retaining runtime checks if static types are bypassed.
When such a check catches an async factory on a built container, the call still
throws, but the factory work that already started is kept: a later `get()`
reuses it, and `dispose()` waits for it and releases what it created.

## Resource disposal

Built and resolved containers dispose factory-created `Disposable` and
`AsyncDisposable` values in reverse creation order while leaving values passed to
`build()` or `override()` untouched:

```ts
await using container = createContainer({ apiUrl: "https://api.example.com" });
const todoService = await container.get("todoService");
```

When the entire container is synchronous and no definition value is
`AsyncDisposable`, `disposeSync()` and `using` are enabled at compile time and
run without promises:

```ts
using container = createContainer({ apiUrl: "https://api.example.com" });
const todoService = container.getSync("todoService");
```

## Behavior that may not be obvious

- An empty dependency list means only that the key has no dependencies. The key
  may be supplied either by `factories()` or by `build()`.
- `ValueOf` treats every key with an empty dependency list as an external value.
  Use it only when the project follows that convention. `build()` itself
  requires exactly the keys that do not have registered factories.
- `get()` always returns a promise, including for synchronous factories. Use
  `getSync()`, `resolveAllSync()`, or `resolveSync()` for an all-synchronous
  path.
- Factory results behave as singletons within one built container. A new call to
  `build()` creates an isolated cache.
- Concurrent `get()` calls in the same container share pending factory work.
- `inject(SomeClass)` supports classes whose constructor takes one dependency
  object. `inject(someFunction)` binds the dependency object passed as the
  function's first argument.
- `alias("someKey")` reuses the resolved value for `someKey` under another key.
- Register classes with other constructor shapes and functions that do not take
  dependencies first using a custom factory.
- Registering the same factory key again replaces the earlier factory.

## Lower-level API

`Container` remains available when direct construction is useful. Its
`factory()` and `value()` methods are the lower-level equivalents of
`factories()` and `build()`. `resolve()` is available with either style.

## Benchmarks

Run a file-specific suite from the repository root:

```sh
pnpm --filter tatenuki bench:resolve
pnpm --filter tatenuki bench:get
```

Each suite compares hand-crafted graphs with deterministically generated graphs
at several sizes. `resolve` varies scan order; `get` always requests the leaf
that pulls in the relevant subgraph.
