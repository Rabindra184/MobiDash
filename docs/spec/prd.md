# Product requirements

## Vision

Xenon is a complete mobile testing infrastructure platform: device management, remote access,
native automation, test orchestration, debugging, reporting, security, integrations and enterprise
administration, for physical iOS and Android devices. Customers can use Xenon-hosted Hubs with their
own device labs (hybrid), or self-host everything.

The end state is the full **feature catalogue** (`feature-catalogue.md`): 328 features in 18 areas
plus five epics, each with an id, priority and current status. This document gives the why and the
shape; the catalogue is the checklist.

## Users

| Role                 | Needs                                                                              |
| -------------------- | ---------------------------------------------------------------------------------- |
| QA engineer          | find a device, use it live, reserve it, run and investigate tests                  |
| Automation engineer  | write tests in Xenon's model or bring WebDriver suites; get evidence for every run |
| Performance engineer | concurrent devices, performance metrics and thresholds                             |
| Lab operator         | add hosts and devices, see their health, recover or retire faulty ones             |
| Organisation admin   | users, teams, projects, policies, quotas, keys, audit                              |
| Viewer               | watch devices and results without control                                          |

## Principles

1. Xenon owns its automation engine, device lifecycle, execution model, streaming and control plane;
   Appium and Maestro are never required (ADR-0009).
2. Streaming never depends on automation or WDA, and a stream failure never ends a test.
3. Manual control and automation have separate, explicit ownership; manual input never silently
   interferes with a running test.
4. A Node failure never takes down the Hub or other Nodes.
5. Every execution leaves correlated evidence on one timeline.
6. Unsupported device operations are reported through a capability matrix, never faked.
7. Self-hosted, team and hosted editions share one codebase.

## Differentiators

| Differentiator             | What Xenon delivers                             | Today                                                            |
| -------------------------- | ----------------------------------------------- | ---------------------------------------------------------------- |
| Independent automation     | its own native runtime and agents               | Appium adapter; native engine designed (`automation-runtime.md`) |
| Independent streaming      | no dependency on automation screenshots         | ✅ Android and iOS                                               |
| Distributed device labs    | customer-owned Nodes anywhere, outbound-only    | ✅                                                               |
| Multi-device orchestration | first-class synchronised tests                  | designed (roles, barriers)                                       |
| Deep diagnostics           | one correlated timeline per execution           | planned                                                          |
| Device reliability         | health, fencing, recovery, quarantine           | ✅ fencing, recovery, quarantine                                 |
| Open architecture          | documented APIs and protocol, extensible agents | ✅ protocol v1 and API contracts                                 |
| Enterprise deployment      | self-hosted and private infrastructure          | partial                                                          |

## Product areas

The catalogue's 18 areas, with where each is specified:

| #   | Area                                           | Spec                                   |
| --- | ---------------------------------------------- | -------------------------------------- |
| 1   | Device discovery and inventory                 | `device-lifecycle.md`                  |
| 2   | Distributed Node infrastructure                | `architecture.md`, `node-protocol.md`  |
| 3   | Allocation and scheduling                      | `data-model.md`, `device-lifecycle.md` |
| 4   | Remote access and streaming                    | `streaming-design.md`                  |
| 5   | Remote interaction and control                 | `streaming-design.md`                  |
| 6   | Native automation engine                       | `automation-runtime.md`, ADR-0009      |
| 7   | App management                                 | to be written with its first tasks     |
| 8   | Device configuration and real-world conditions | to be written                          |
| 9   | Execution orchestration                        | `automation-runtime.md`                |
| 10  | Diagnostics and debugging                      | to be written with evidence capture    |
| 11  | Multi-device testing                           | `automation-runtime.md`                |
| 12  | Performance monitoring                         | to be written                          |
| 13  | Artifacts and evidence                         | ADR-0012, `api-contracts.md`           |
| 14  | CI/CD and integrations                         | `api-contracts.md`                     |
| 15  | Identity and access                            | `security.md`                          |
| 16  | Security and compliance                        | `security.md`                          |
| 17  | Analytics and administration                   | to be written                          |
| 18  | Operations and support                         | `architecture.md` (deployment)         |

## Dashboard (target information architecture)

| #   | Section                | Contents                                     | Today                       |
| --- | ---------------------- | -------------------------------------------- | --------------------------- |
| 1   | Overview               | activity, availability, execution statistics | Overview, Lab               |
| 2   | Device Farm            | devices, filters, groups, health, inventory  | Devices                     |
| 3   | Remote Access          | live streaming and manual control            | ✅ Remote control           |
| 4   | Automation             | tests, suites, workflows                     | —                           |
| 5   | Executions             | running, queued, completed, failed           | Sessions (history)          |
| 6   | Test Analytics         | trends, reliability, coverage, utilisation   | —                           |
| 7   | Debug Center           | logs, network, screenshots, recordings       | —                           |
| 8   | Multi-device Testing   | device groups, synchronised scenarios        | —                           |
| 9   | Applications           | APK, AAB, IPA, versions                      | Apps (v1 library)           |
| 10  | Artifacts              | videos, screenshots, logs, evidence          | —                           |
| 11  | Nodes & Infrastructure | Node health, registration, configuration     | Nodes                       |
| 12  | Integrations           | CI/CD, APIs, webhooks, SDKs                  | Webhooks (v1)               |
| 13  | Organization           | projects, users, teams, permissions          | —                           |
| 14  | Security & Audit       | policies, access history, compliance         | —                           |
| 15  | Administration         | configuration, storage, quotas               | AI settings, Single sign-on |

## Non-functional targets

| Metric                 | Target                         | Measured                                                   |
| ---------------------- | ------------------------------ | ---------------------------------------------------------- |
| Hub API p95            | < 300 ms (enterprise < 200 ms) | not measured                                               |
| Device discovery       | < 10 s                         | ~1 s Android, ~3 s iOS                                     |
| Allocation             | < 5 s                          | not benchmarked; tens of ms in tests when a device is free |
| Node failure detection | < 30 s                         | 15 s (configurable)                                        |
| Android stream         | 30 fps (30–60)                 | 55–60 fps                                                  |
| iOS stream             | 30 fps (30–60)                 | 50–60 fps                                                  |
| Input to screen        | < 150 ms                       | 90–125 ms Android; ~180 ms iOS                             |
| Scale                  | 10–500+ devices, 1–50 Nodes    | 3 devices, 1 Node                                          |

## Boundaries

See "Product boundaries" in `feature-catalogue.md`: native app testing, manual testing, the native
engine and the distributed farm are core; browser testing, TV/OTT, simulators and AI test generation
are later expansions.

## Compliance

Security features support certifications but do not confer them. SOC 2, ISO 27001 or GDPR claims
require organisational controls, processes and, where applicable, independent assessment.
