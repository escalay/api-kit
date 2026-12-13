# 0006 One active deployment for a portable app

Status: accepted (since v1.50.0).

A browser app can opt into both runtime entry points. It keeps a stable public origin, app-owned keys, PostgreSQL
and private object keys. Docker uses a Node server and a separate pg-boss runner. Workers uses native queues and cron.
The app declares jobs once, and the kit copies the selected providers into the repository.
An independently deployed Forgery service handles CPU-intensive rendering.

A move fences new work, drains previously admitted jobs and verifies the public destination before retiring the source.
There is no queue transfer or automatic failover. Unconfirmed delivery blocks a move. The previous release remains
available for a deliberate rollback. Operational signals use an observer interface independent of product telemetry.

See [portable deployments](../portable.md) for setup, recovery and checks.
