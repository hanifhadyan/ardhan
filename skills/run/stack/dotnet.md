Sources: dotnet/skills plugins/dotnet-aspnetcore/skills/dotnet-webapi/SKILL.md @ cc396423 (MIT); ECC skills/dotnet-patterns @ 4adeee67 (MIT). Merged and shortened.

# .NET and ASP.NET Core Web API

Read the `.csproj` (target framework, packages), `Program.cs`, existing controllers or endpoint files, DTO and error-handling types first. Follow what the project already does. Do not mix controllers and minimal APIs in one project. A new project defaults to minimal APIs.

C# basics:
- Keep nullable reference types on and honor the warnings. Guard clauses at the top of public methods.
- `async` all the way: no `.Result` or `.Wait()`. Pass a `CancellationToken` down every async call. Use `Task.WhenAll` for independent work.
- Depend on abstractions through DI. Register with the interface. Use the options pattern (`IOptions<T>`) for config, not static reads.
- Records or `init` properties for immutable data. Catch specific exceptions only.

DTOs:
- Dedicated request and response types. Never expose EF Core entities: they leak navigation and internal fields.
- `sealed record`: positional for responses, `init` properties with data annotations for requests. Name them `Create{Entity}Request`, `{Entity}Response`, `{Entity}ListResponse`. No mutable `{ get; set; }` DTOs.
- Dates: `DateTimeOffset`, not `DateTime`. Add `<summary>` XML docs to API-facing types, they flow into OpenAPI.
- Enums serialize as strings (`JsonStringEnumConverter`, set separately for minimal APIs and for controllers) unless the API already uses integers.
- Do not tighten JSON settings (strict numbers, case-sensitive names) on an existing API: it can break current clients.
- Minimal APIs do not validate data annotations by themselves. On .NET 10 and later call `AddValidation()`.

Endpoints:
- Minimal APIs: one static class per resource with a `Map<Resource>` extension method, called from `Program.cs`. Prefer `TypedResults`. A handler with several result types needs an explicit `Results<Ok<T>, NotFound>` return type, or the compiler reports `CS1593`.
- Status codes: GET 200 or 404, POST 201 with a `Location` header (400, 409 on error), PUT and PATCH 200 or 404, DELETE 204 or 404.
- Accept a `CancellationToken` in every endpoint and forward it.
- Do not inject the data store into controllers or handlers. Use the project's service layer, with an interface if the project does that.

OpenAPI: check what is configured first. .NET 9 and later: built-in `AddOpenApi()` and `MapOpenApi()`, and no `Swashbuckle.*` package. .NET 8 or older, or a project that already uses Swashbuckle: keep it. Add `.WithName`, `.WithSummary` and `.Produces<T>()` to endpoints.

Errors: one global handler, RFC 7807 Problem Details. `AddProblemDetails()`, `UseExceptionHandler()`, and an `IExceptionHandler` for custom exception-to-status mapping (put it in `Middleware/`). Never put `exception.Message` in the response, and log before returning `true`.

Avoid: entities in responses, missing `CancellationToken`, 200 for a create, `DateTime` in DTOs, a second error format, blocking calls on async code.

Checks: `dotnet build` (no new warnings) and `dotnet test`. Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead. For new endpoints, check the OpenAPI document loads and add a `.http` request per endpoint only if the repo keeps such files.
