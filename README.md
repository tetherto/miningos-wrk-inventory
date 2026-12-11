# miningos-wrk-inventory

Hyperswarm RPC worker for managing mining equipment spare parts and container component inventory - handles registration, tracking, and querying of PSUs, hashboards, controllers, and cooling systems.

## Table of Contents

1. [Overview](#overview)
2. [Prerequisites](#prerequisites)
3. [Installation](#installation)
4. [Configuration](#configuration)
5. [Starting the Worker](#starting-the-worker)
6. [Architecture](#architecture)
7. [RPC Methods](#rpc-methods)
8. [Development](#development)
9. [Troubleshooting](#troubleshooting)
10. [Contributing](#contributing)

## Overview

The Inventory Worker extends the base `miningos-tpl-wrk-thing` template to provide inventory management for mining farm spare parts:
- Registers devices and spare parts with unique identification
- Tracks parent device relationships and part lineage
- Enforces validation rules for data consistency
- Generates unique part codes automatically
- Maintains device information history
- Supports multiple part types through specialized worker classes

Each facility deploys inventory workers for different part categories to maintain organized spare part tracking across the mining operation.

## Prerequisites

- Node.js >= 20.0
- `hp-rpc-cli` tool for testing RPC methods (install via Hyperswarm tools)

## Installation

1. Clone the repository:
```bash
git clone https://github.com/tetherto/miningos-wrk-inventory.git
cd miningos-wrk-inventory
```

2. Install dependencies:
```bash
npm install
```

3. Setup configuration files:
```bash
bash setup-config.sh
```

## Configuration

### Common Configuration (config/common.json)

Configure worker logging and debug settings:

```json
{
  "dir_log": "logs",
  "debug": 0
}
```

### HBM Tanks (config/global.config.json)

Optional. The `hbm` block describes the ACME container tanks and is read by the PSU, hashboard and controller workers at start. See [HBM (ACME Container) Contract](#hbm-acme-container-contract) for the shape; `config/global.config.json.example` carries a complete block.

- `location` must be a known inventory location.
- `tanks` needs at least one entry; each `number` is a unique positive integer, `type` is `canaan` or `whatsminer`, `positions` is a positive integer.
- `brands` maps each brand code to `canaan` or `whatsminer`; every tank type needs at least one brand.
- `models` is keyed by `psu`, `hashboard` or `controller`.

A worker with a malformed block, or a `global.config.json` it cannot parse, stops at start with `ERR_HBM_CONFIG_INVALID` and the reason. A worker without the block runs with the tank rules off. Deploy the same block to all three part workers; `getWrkConf` returns it to callers.

### Work Order Files (config/base.thing.json)

Optional keys read by the work order worker. All sizes are in bytes.

| Key | Default | Meaning |
|-----|---------|---------|
| `workOrderFileMaxBytes` | 50 MiB | Largest file, in either upload mode |
| `workOrderFileSingleMaxBytes` | `workOrderFileMaxBytes` if set, else 10 MiB | Largest file `storeFile` accepts in one call and `loadFile` returns without a range. Never above `workOrderFileMaxBytes` |
| `workOrderFileUploadTtlMs` | 15 min | How long an unfinished chunk upload lives after its last chunk |
| `workOrderFileUploadSweepItvMs` | 60 s | How often expired chunk uploads are cleared |
| `workOrderFileMimeAllowlist` | images, PDF, text, CSV, JSON, zip, rar | Accepted MIME types. Zip and rar uploads must start with an archive signature |
| `workOrderCloseChecks` | `false` | Turns on the repair close checks (see [Work Order Close Rules](#work-order-close-rules)). Turn it on with the UI release that sends `confirmedIssues` |

## Starting the Worker

The inventory worker supports multiple specialized types for different part categories.

### Miner Parts

#### PSU (Power Supply Unit) Worker
```bash
DEBUG="*" node worker.js --wtype wrk-inventory-rack-miner_part-psu --env development --rack rack-1
```

#### Hashboard Worker
```bash
DEBUG="*" node worker.js --wtype wrk-inventory-rack-miner_part-hashboard --env development --rack rack-1
```

#### Controller Worker
```bash
DEBUG="*" node worker.js --wtype wrk-inventory-rack-miner_part-controller --env development --rack rack-1
```

### Container Parts

#### Dry Cooler Worker
```bash
DEBUG="*" node worker.js --wtype wrk-inventory-rack-container_part-drycooler --env development --rack rack-1
```

### Custom Configuration
```bash
# Change environment
node worker.js --wtype wrk-inventory-rack-miner_part-psu --env production --rack rack-0

# Enable debug output
DEBUG="*" node worker.js --wtype wrk-inventory-rack-miner_part-psu --env development --rack rack-1
```

## Architecture

### Core Components

#### Worker Hierarchy
```
WrkRack (from miningos-tpl-wrk-thing)
  └── WrkInventoryRack (workers/lib/worker-base.js)
      ├── WrkMinerPartRack (workers/lib/miner_part-worker-base.js)
      │   ├── WrkPsuMinerPartRack (workers/psu.miner_part.rack.inventory.wrk.js)
      │   ├── WrkHashboardMinerPartRack (workers/hashboard.miner_part.rack.inventory.wrk.js)
      │   └── WrkControllerMinerPartRack (workers/controller.miner_part.rack.inventory.wrk.js)
      └── WrkContainerPartRack (workers/lib/container_part-worker-base.js)
          └── WrkDrycoolerContainerPartRack (workers/drycooler.container_part.rack.inventory.wrk.js)
```

### Part Code Generation

Each registered part receives a unique code in the format:
```
{PREFIX}-{MINER_MODEL}-{SUBTYPE}-{NUMBER}
```

Examples:
- `PSU-WM-CB6_V5-01` (PSU for Whatsminer M56, CB6_V5 model)
- `HB-AM-S19XP-03` (Hashboard for Antminer S19 XP)
- `CTRL-AV-A1246-02` (Controller for Avalon A1246)

### HBM (ACME Container) Contract

Parts installed in the ACME container are tracked per tank seat. The names below are shared with `miningos-app-node` and must not drift.

| Field | Where | Meaning |
|-------|-------|---------|
| `info.pos` | part | Seat as `<tank>_<position>`, e.g. `1_75`. Only set while `info.location` is `acme.container` |
| `info.devicePos` | work order | Seat of the part when the work order was opened |
| `info.confirmedIssues` | work order | Confirmed issue keys, e.g. `hb_repair.i2c_bus` |
| `info.locked`, `info.lockedBy`, `info.lockedAt` | work order | Lock state |
| `partsMoves[].fromPos`, `partsMoves[].toPos` | work order | Seat trail of a move or replacement |

Work order type `5` (`HBM`) is a repair work order for a PSU, hashboard or controller. Types `3`, `4` and `5` are the repair types (`WORK_ORDER_REPAIR_TYPES`).

Tanks are described by the `hbm` block of `config/global.config.json`, read by the PSU, hashboard and controller workers:

```json
{
  "hbm": {
    "location": "acme.container",
    "tanks": [
      { "number": 1, "type": "canaan", "positions": 150 },
      { "number": 2, "type": "whatsminer", "positions": 150 }
    ],
    "brands": { "av": "canaan", "wm": "whatsminer" },
    "models": {
      "hashboard": ["A3197", "M66S"],
      "controller": ["CB-AVA", "CB6V2"],
      "psu": ["PS273A"]
    }
  }
}
```

`brands` maps a part's brand code (`info.parentDeviceModel`) to a tank type. `models` lists the part models that belong to the container.

Error codes added for this contract live in `ERRORS` in `workers/lib/constants.js`.

### Validation Rules

The worker enforces strict validation:

1. **Unique Identifiers**: `serialNum` and `macAddress` must be unique across all parts
2. **Parent Device Consistency**: `parentDeviceId` and `parentDeviceCode` must both be present or both absent
3. **Model-Type Matching**: `parentDeviceModel` must be contained within `parentDeviceType`
   - Example: Model `"wm"` must be in type `"miner-wm-m56"`
4. **Required Fields by Type**:
   - PSUs: `serialNum` required
   - Hashboards: `serialNum` recommended
   - Controllers: `serialNum` recommended

### Tank Seat Rules

Active on the PSU, hashboard and controller workers when the `hbm` block is configured. Checked on `registerThing` and `updateThing` whenever a part's location or seat changes, and when the brand code of a seated hashboard or controller changes; any other update is not checked.

| Rule | Error |
|------|-------|
| A part in the container location needs `info.pos` | `ERR_PART_POS_REQUIRED` |
| `info.pos` is `<tank>_<position>` without leading zeros, the tank exists and the position is within it | `ERR_PART_POS_INVALID` |
| `info.pos` is not accepted outside the container location | `ERR_PART_POS_NOT_ALLOWED` |
| A hashboard or controller's brand code (`info.parentDeviceModel`) must map to the tank's type. PSUs fit any tank | `ERR_PART_TANK_VENDOR_MISMATCH` |
| No other part of the same type holds the seat | `ERR_PART_POS_OCCUPIED` |
| Changing the seat of a registered part needs `info.workOrderId` | `ERR_PART_MOVE_REQUIRES_WO` |

A part entering the container becomes `in_operation` and a part leaving it becomes `faulty`, unless the request carries a status. The seat is cleared when a part leaves. A seat is held from the check until the write finishes, so two requests for one seat cannot both succeed. Writes to the same part run one after another.

### Tank Stats

With the `hbm` block configured, a part in the container location is no longer a spare: it is left out of `spare_parts_cnt`, `spare_parts_type_group_cnt`, `spare_part_inventory_status_group_cnt` and `spare_part_inventory_location_group_cnt`. Each part worker also writes `seated_parts_tank_group_cnt`, the number of its parts seated per tank, keyed by tank number:

```json
{ "spare_parts_cnt": 12, "seated_parts_tank_group_cnt": { "1": 148, "2": 150 } }
```

A part in the container whose `info.pos` does not name a seat of a configured tank is counted in neither. Without the `hbm` block the stats are unchanged and `seated_parts_tank_group_cnt` is not written. The ork needs a `seated_parts_tank_group_cnt_aggr` entry in its `aggr.stats.json` to serve the count.

### Work Order Close Rules

`info.confirmedIssues` is a list of keys from `WORK_ORDER_CONFIRMED_ISSUES` in `workers/lib/constants.js`: 5 parents and 15 subcategories. Only subcategory keys are stored, each prefixed by its parent (`cb_replace.erratic_behavior`, `psu_replace.erratic_behavior`); labels are not stored. Every write that carries the field must send an array of known keys without duplicates, else `ERR_WO_CONFIRMED_ISSUES_INVALID`.

With `workOrderCloseChecks` on, a repair work order (type `3`, `4` or `5`) going to `closed`, by update or by registering it closed, must pass these checks against the work order as it will be after the write:

| Rule | Error |
|------|-------|
| `info.issue` is not empty | `ERR_WO_CLOSE_ISSUE_REQUIRED` |
| `info.confirmedIssues` has at least one key | `ERR_WO_CLOSE_CONFIRMED_ISSUES_REQUIRED` |
| With `other.clarify_in_remarks` selected, the work order has a comment of kind `note` | `ERR_WO_CLOSE_REMARKS_REQUIRED` |

Register and Move work orders, and cancelling, are not checked.

A closed, unlocked repair work order accepts an update that changes only `confirmedIssues` without a reopen; other info fields may be resent with their stored values. The list may not become empty there (`ERR_WO_CLOSE_CONFIRMED_ISSUES_REQUIRED`). Every other edit still needs a reopen.

The worker owns `info.closedAt`: it is stamped on the move to `closed` and nulled on reopen. A value sent by the caller is ignored, so a backfill keeps the original closure date and a reopen and re-close moves it.

A work order is locked or unlocked only by a lock-only update: one whose `info` carries `locked` (a boolean, else `ERR_WO_LOCK_INVALID`) and no other field but `lockedBy` / `lockedAt`. The worker stamps `lockedBy` / `lockedAt` itself. Lock fields sent with any other update are dropped. A locked work order refuses every write except that unlock (`ERR_WO_LOCKED`).

## RPC Methods

All RPC methods are exposed via Hyperswarm. Use `hp-rpc-cli` for testing.

### registerThing

Register a new spare part in inventory.

**Parameters:**
- `info` (object): Device information
  - `serialNum` (string): Serial number (required for PSUs)
  - `macAddress` (string, optional): MAC address if applicable
  - `parentDeviceModel` (string): Parent device model (`am`, `wm`, `av`)
  - `parentDeviceType` (string): Full parent device type (e.g., `miner-wm-m56`)
  - `parentDeviceId` (string, optional): UUID of parent device
  - `parentDeviceCode` (string, optional): Short code of parent device
  - `parentDeviceSN` (string, optional): Parent device serial number
  - `subType` (string): Part sub-type/model (e.g., `CB6_V5`)
  - `site` (string): Installation site name
  - `location` (string): Specific location within site
  - `status` (string, optional): Operational status
- `opts` (object, optional): Additional options

**Example:**
```bash
hp-rpc-cli -s inventory -m registerThing -d '{
  "info": {
    "serialNum": "SN_123456",
    "macAddress": "aa:bb:cc:dd:ee:ff",
    "parentDeviceModel": "wm",
    "parentDeviceType": "miner-wm-m56",
    "parentDeviceId": "550e8400-e29b-41d4-a716-446655440000",
    "parentDeviceCode": "WM-M56-001",
    "parentDeviceSN": "WM_SN_789",
    "subType": "CB6_V5",
    "site": "Test",
    "location": "Lab - Rack A1",
    "status": "active"
  },
  "opts": {}
}'
```

**Response:**
```json
{
  "id": "e33abf5e-1a81-4ec4-9b2a-ac80c953b2c9",
  "code": "PSU-WM-CB6_V5-01",
  "info": { ... },
  "createdAt": "2024-12-01T10:30:00.000Z"
}
```

### updateThing

Update existing device information.

**Parameters:**
- `id` (string): Device UUID
- `info` (object): Fields to update (same structure as registerThing)

**Example:**
```bash
hp-rpc-cli -s inventory -m updateThing -d '{
  "id": "e33abf5e-1a81-4ec4-9b2a-ac80c953b2c9",
  "info": {
    "status": "in_repair",
    "location": "Repair Shop - Bench 3"
  }
}'
```

### forgetThings

Remove devices from inventory.

**Parameters:**
- `ids` (array): Array of device UUIDs to remove

**Example:**
```bash
hp-rpc-cli -s inventory -m forgetThings -d '{
  "ids": ["e33abf5e-1a81-4ec4-9b2a-ac80c953b2c9"]
}'
```

### listThings

Retrieve all registered devices in this worker's inventory.

**Parameters:**
- (none)

**Example:**
```bash
hp-rpc-cli -s inventory -m listThings -d '{}'
```

**Response:**
```json
[
  {
    "id": "e33abf5e-1a81-4ec4-9b2a-ac80c953b2c9",
    "code": "PSU-WM-CB6_V5-01",
    "info": {
      "serialNum": "SN_123456",
      "parentDeviceModel": "wm",
      "subType": "CB6_V5",
      "site": "Test",
      "status": "active"
    }
  }
]
```

### storeFile / loadFile / removeFile

Work order worker only. Every call takes `type: "work_order"` and `workOrderId`. `storeFile` and `removeFile` are refused on a locked work order (`ERR_WO_LOCKED`), and `storeFile` is refused on a closed or cancelled one (`ERR_WO_INVALID_STATUS_TRANSITION`).

**storeFile, single call:** `name`, `mime`, `contentBase64`, up to `workOrderFileSingleMaxBytes`. Returns the file meta (`id`, `name`, `mime`, `size`, `blobRef`, `ts`, `user`), which the caller adds to the work order's `info.files` with `updateThing`; `loadFile` and `removeFile` look files up there.

**storeFile, chunk mode:** for files up to `workOrderFileMaxBytes`, in chunks of up to 8 MiB sent in order.
- Chunk 0: `chunkIndex: 0`, `name`, `mime`, `contentBase64`. Returns `{ uploadId, chunkIndex, size }`.
- Later chunks: `uploadId`, `chunkIndex`, `contentBase64`. Set `lastChunk: true` on the final chunk to get the file meta back.
- Resending the last stored chunk (e.g. after a lost reply) returns the same ack. A chunk sent while the same upload is still writing fails with `ERR_FILE_UPLOAD_BUSY` and can be retried.
- Other errors: `ERR_FILE_CHUNK_INVALID`, `ERR_FILE_CHUNK_OUT_OF_ORDER`, `ERR_FILE_CHUNK_TOO_LARGE`, `ERR_FILE_UPLOAD_NOT_FOUND` (unknown or expired upload), `ERR_FILE_TOO_LARGE`, `ERR_FILE_MIME_NOT_ALLOWED`, `ERR_FILE_SIGNATURE_MISMATCH`.

**loadFile:** `fileId`. Without `offset` / `length` returns `{ contentBase64 }` for files up to `workOrderFileSingleMaxBytes`, else `ERR_FILE_RANGE_REQUIRED`. With them, returns up to 8 MiB as `{ contentBase64, offset, length, size }`; a bad range fails with `ERR_FILE_RANGE_INVALID`.

**removeFile:** `fileId`. Returns `{ cleared }`.

## Development

### Running Tests
```bash
npm test              # Run linting (test = lint for this worker)
npm run lint          # Check code style (Standard.js)
npm run lint:fix      # Auto-fix linting issues
```

### Project Structure
```
.
├── config/                    # Configuration files
│   ├── common.json            # Worker configuration
│   ├── base.thing.json        # Thing template
│   └── facs/                  # Facility configs
│       └── net.config.json    # Network settings
├── workers/
│   ├── psu.miner_part.rack.inventory.wrk.js
│   ├── hashboard.miner_part.rack.inventory.wrk.js
│   ├── controller.miner_part.rack.inventory.wrk.js
│   ├── drycooler.container_part.rack.inventory.wrk.js
│   └── lib/
│       ├── worker-base.js             # Base inventory worker
│       ├── miner_part-worker-base.js  # Miner part base
│       ├── container_part-worker-base.js
│       ├── constants.js               # Part type definitions
│       ├── utils.js                   # Helpers
│       └── stats.js                   # Metrics
├── status/                    # Runtime status data
├── store/                     # Persistent storage
└── worker.js                  # Entry point
```

### Adding New Part Types

To add a new part type:

1. Add constant to `workers/lib/constants.js`:
```javascript
MINER_PART_TYPES: {
  NEW_PART: {
    name: 'new_part',
    prefix: 'NP'
  }
}
```

2. Create worker file `workers/new_part.miner_part.rack.inventory.wrk.js`:
```javascript
const { MINER_PART_TYPES } = require('./lib/constants.js')
const WrkMinerPartRack = require('./lib/miner_part-worker-base.js')

class WrkNewPartMinerPartRack extends WrkMinerPartRack {
  getThingType () {
    return super.getThingType() + `-${MINER_PART_TYPES.NEW_PART.name}`
  }

  _validateRegisterThing (data) {
    super._validateRegisterThing(data)
    // Add custom validation
  }
}

module.exports = WrkNewPartMinerPartRack
```

3. Start worker:
```bash
node worker.js --wtype wrk-inventory-rack-miner_part-new_part --env development --rack rack-1
```

## Troubleshooting

### Common Issues

1. **Worker fails to start**
   - Verify configuration files exist: `bash setup-config.sh`
   - Check `config/common.json` has valid JSON syntax
   - Ensure `config/facs/net.config.json` has proper network settings

2. **Cannot register thing - ERR_THING_SERIALNUM_EXISTS**
   - Serial number already exists in this worker's inventory
   - Use `listThings` to find the duplicate
   - Either update the existing thing or use a different serial number

3. **Cannot register thing - ERR_THING_MACADDRESS_EXISTS**
   - MAC address already exists in this worker's inventory
   - MAC addresses are case-insensitive
   - Check for duplicates with `listThings`

4. **Cannot register thing - ERR_PARENT_DEVICE_INFO_INVALID**
   - `parentDeviceId` and `parentDeviceCode` must both be present or both absent
   - If setting one, you must set the other

5. **Cannot register thing - ERR_PARENT_DEVICE_MODEL_TYPE_MISMATCH**
   - The `parentDeviceModel` must be contained in `parentDeviceType`
   - Example: Model `"wm"` should be in type `"miner-wm-m56"`
   - Check your model and type values match

6. **RPC connection issues**
   - Verify Hyperswarm network configuration in `config/facs/net.config.json`
   - Check DHT bootstrap nodes are accessible
   - Ensure no firewall blocking UDP traffic
   - Verify worker is running with `DEBUG="*"` to see connection logs

7. **hp-rpc-cli command not found**
   - Install Hyperswarm RPC CLI tools
   - Ensure the tool is in your PATH
   - Try using the full path to the binary

## Contributing

Contributions are welcome and appreciated!

### How to Contribute

1. **Fork** the repository
2. **Create a new branch** for your feature or fix:
   ```bash
   git checkout -b feature/your-feature-name
   ```
3. **Make your changes** and ensure tests pass:
   ```bash
   npm test
   ```
4. **Push** to your fork:
   ```bash
   git push origin feature/your-feature-name
   ```
5. **Open a Pull Request** describing what you changed and why

### Guidelines

- Follow Standard.js code style (`npm run lint`)
- Add validation for new fields or part types
- Keep PRs focused—one feature or fix per pull request
- Update documentation (README, CLAUDE.md) as needed
- Ensure all tests pass before submitting
- Test RPC methods with `hp-rpc-cli` before submitting
