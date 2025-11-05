import { calculateObjectSize, formatBytes } from './utils.js';
import { updatePlayersData, updateWorldData } from '../database.js';

const DATABASE_UPDATE_INTERVAL = 1000; // 1 time per second for persistence/migration logic
const ROW_SIZE_THRESHOLD_KB = 190; // Start sharding/migration when a row reaches 190KB
const ROW_SIZE_THRESHOLD_BYTES = ROW_SIZE_THRESHOLD_KB * 1024;
const COLLECTION_NAME = 'retroverse_state_v1';

export class StateManager {
    constructor(room) {
        this.room = room;
        this.gameStates = [];
        this.playersData = {}; // Aggregate of all player data from all records
        this.userIdToRecordId = new Map(); // Tracks which record each player's data is in
        this.lastSavedPlayersDataByRecord = new Map(); // Tracks changes per-record
        this.persistenceInterval = null;
    }

    initialize(initialRecords) {
        this.gameStates = initialRecords;
        this.aggregateAllPlayerData();
        this.startPersistenceLoop();
    }

    aggregateAllPlayerData() {
        this.playersData = {};
        this.userIdToRecordId.clear();
        this.lastSavedPlayersDataByRecord.clear();

        this.gameStates.forEach(record => {
            const recordPlayers = record.slot_1 || {};
            Object.assign(this.playersData, recordPlayers);
            for (const uid in recordPlayers) {
                this.userIdToRecordId.set(uid, record.id);
            }
            this.lastSavedPlayersDataByRecord.set(record.id, JSON.parse(JSON.stringify(recordPlayers)));
        });
    }

    updateFromSubscription(newStates) {
        this.gameStates = newStates;
        // Re-aggregate data based on the fresh state from the database
        this.aggregateAllPlayerData();
    }

    updatePlayerPosition(userId, username, position) {
        this.playersData[userId] = {
            username,
            position,
            timestamp: new Date().toISOString()
        };
    }

    startPersistenceLoop() {
        if (this.persistenceInterval) {
            clearInterval(this.persistenceInterval);
        }
        this.persistenceInterval = setInterval(async () => {
            await this.runPersistenceAndMigration();
        }, DATABASE_UPDATE_INTERVAL);
    }

    async runPersistenceAndMigration() {
        let activeRecord = this.gameStates.length > 0 ? this.gameStates[this.gameStates.length - 1] : null;

        // --- Migration Logic ---
        await this.checkForAndPerformMigration();

        // --- Sharding for New Players ---
        activeRecord = this.gameStates.length > 0 ? this.gameStates[this.gameStates.length - 1] : null;
        if (activeRecord) {
            const activeRecordSize = calculateObjectSize(activeRecord);
            if (activeRecordSize > ROW_SIZE_THRESHOLD_BYTES) {
                console.warn(`Active record size (${formatBytes(activeRecordSize)}) is over threshold. Creating new record for new players...`);
                try {
                    const newRecord = await this.room.collection(COLLECTION_NAME).create({ slot_0: {}, slot_1: {} });
                    this.gameStates.push(newRecord);
                    this.lastSavedPlayersDataByRecord.set(newRecord.id, {});
                    activeRecord = newRecord; // The new record is now active.
                } catch (e) {
                    console.error("Failed to create new shard record:", e);
                }
            }
        } else {
            console.error("No active record found. Cannot save player data.");
            return;
        }

        // --- Persistence Logic ---
        // 1. Assign new players to the current active record
        for (const uid in this.playersData) {
            if (!this.userIdToRecordId.has(uid)) {
                this.userIdToRecordId.set(uid, activeRecord.id);
                console.log(`Assigned new player ${uid} to active record ${activeRecord.id}`);
            }
        }

        // 2. Group players by their assigned record for saving
        const playersByRecord = new Map();
        for (const [uid, recordId] of this.userIdToRecordId.entries()) {
            if (!playersByRecord.has(recordId)) {
                playersByRecord.set(recordId, {});
            }
            if (this.playersData[uid]) {
                playersByRecord.get(recordId)[uid] = this.playersData[uid];
            }
        }

        // 3. Compare and update each record if its data has changed
        for (const [recordId, currentRecordPlayers] of playersByRecord.entries()) {
            const lastSaved = this.lastSavedPlayersDataByRecord.get(recordId) || {};
            if (JSON.stringify(currentRecordPlayers) !== JSON.stringify(lastSaved)) {
                console.log(`Player data for record ${recordId} has changed, updating database...`);
                updatePlayersData(this.room, recordId, currentRecordPlayers);
                this.lastSavedPlayersDataByRecord.set(recordId, JSON.parse(JSON.stringify(currentRecordPlayers)));
            }
        }
    }

    async checkForAndPerformMigration() {
        for (const record of [...this.gameStates]) { // Iterate on a copy
            if (!record) continue;

            const recordSize = calculateObjectSize(record);

            if (recordSize > ROW_SIZE_THRESHOLD_BYTES) {
                console.warn(`Record ${record.id} size (${formatBytes(recordSize)}) is over threshold. Starting migration...`);

                const playersInRecord = record.slot_1 || {};
                const playerIds = Object.keys(playersInRecord);

                if (playerIds.length < 2) {
                    console.log(`Record ${record.id} is oversized but has too few players to migrate. Skipping.`);
                    continue;
                }

                const sortedPlayers = playerIds.map(id => ({ id, ...playersInRecord[id] }))
                    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

                const playersToMoveCount = Math.ceil(sortedPlayers.length / 2);
                const playersToMove = sortedPlayers.slice(0, playersToMoveCount);
                const playersToKeep = sortedPlayers.slice(playersToMoveCount);

                let activeRecord = this.gameStates[this.gameStates.length - 1];
                let destinationRecord = activeRecord;

                if (destinationRecord && destinationRecord.id === record.id) {
                    console.log("Active record is full. Creating a new record to be the migration target.");
                    try {
                        const newRecord = await this.room.collection(COLLECTION_NAME).create({ slot_0: {}, slot_1: {} });
                        this.gameStates.push(newRecord);
                        this.lastSavedPlayersDataByRecord.set(newRecord.id, {});
                        destinationRecord = newRecord;
                        activeRecord = newRecord;
                    } catch (e) {
                        console.error("Failed to create new shard record for migration:", e);
                        break;
                    }
                }

                const newSourcePlayers = playersToKeep.reduce((acc, p) => { acc[p.id] = { username: p.username, position: p.position, timestamp: p.timestamp }; return acc; }, {});
                const destinationPlayers = { ...(destinationRecord.slot_1 || {}) };
                playersToMove.forEach(p => {
                    destinationPlayers[p.id] = { username: p.username, position: p.position, timestamp: p.timestamp };
                });

                console.log(`Migrating ${playersToMove.length} players from ${record.id} to ${destinationRecord.id}.`);

                await Promise.all([
                    updatePlayersData(this.room, record.id, newSourcePlayers),
                    updatePlayersData(this.room, destinationRecord.id, destinationPlayers)
                ]);

                playersToMove.forEach(p => this.userIdToRecordId.set(p.id, destinationRecord.id));
                record.slot_1 = newSourcePlayers;
                destinationRecord.slot_1 = destinationPlayers;
                this.lastSavedPlayersDataByRecord.set(record.id, JSON.parse(JSON.stringify(newSourcePlayers)));
                this.lastSavedPlayersDataByRecord.set(destinationRecord.id, JSON.parse(JSON.stringify(destinationPlayers)));

                console.log("Migration complete for this cycle.");
                break; // Handle one migration per interval
            }
        }
    }
}