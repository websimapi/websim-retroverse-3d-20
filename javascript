import { PLAYER_DATA_SLOT, WORLD_DATA_SLOT } from './shared.js';
const COLLECTION_NAME = 'retroverse_state_v1';

export async function getAllGameStateRecords(room) {
    return new Promise(resolve => {
        const getAndResolve = () => {
            const records = room.collection(COLLECTION_NAME).getList();
            if (records && records.length > 0) {
                // Sort by creation time to ensure consistent order (oldest first)
                const sortedRecords = [...records].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
                resolve(sortedRecords);
                return true;
            }
            return false;
        };

        if (getAndResolve()) return;

        // If not available immediately, subscribe and wait
        let resolved = false;
        const unsubscribe = room.collection(COLLECTION_NAME).subscribe((records) => {
            if (resolved) return;
            if (records && records.length > 0) {
                resolved = true;
                unsubscribe();
                const sortedRecords = [...records].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
                resolve(sortedRecords);
            }
        });

        // Timeout fallback
        setTimeout(() => {
            if (!resolved) {
                unsubscribe();
                const finalRecords = room.collection(COLLECTION_NAME).getList();
                if (finalRecords && finalRecords.length > 0) {
                    const sortedRecords = [...finalRecords].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
                    resolve(sortedRecords);
                } else {
                    resolve([]); // Resolve with empty if still nothing
                }
            }
        }, 3000);
    });
}

export async function initializeAndGetGameStates(room) {
    console.log("Host is initializing database with sharding support...");

    let records = await getAllGameStateRecords(room);

    if (records.length > 0) {
        console.log(`Found ${records.length} existing game state records.`);
        return records;
    }

    // --- Creation Phase ---
    console.log("No game state found. Creating the first master record.");
    const initialState = {};
    for (let i = 0; i < 10; i++) {
        initialState[`slot_${i}`] = {};
    }

    try {
        await room.collection(COLLECTION_NAME).create(initialState);
        console.log("First record created successfully.");
        // Wait a bit for propagation and re-fetch
        await new Promise(r => setTimeout(r, 500));
        return await getAllGameStateRecords(room);
    } catch (e) {
        console.error("Failed to create the first game state. Another host might have just created it. Refetching.", e);
        // If creation fails (e.g., race condition), another host likely succeeded.
        await new Promise(r => setTimeout(r, 1000));
        return await getAllGameStateRecords(room);
    }
}

// ... existing code ...
export async function updatePlayersData(room, recordId, playersData) {
// ... existing code ...
export async function updateWorldData(room, recordId, worldData) {
// ... existing code ...
}


export function subscribeToAllGameStates(room, callback) {
    return room.collection(COLLECTION_NAME).subscribe(records => {
        if (records && records.length > 0) {
            const sortedRecords = [...records].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            callback(sortedRecords);
        } else {
            callback([]);
        }
    });
}

import { initializeAndGetGameStates, subscribeToAllGameStates, updatePlayersData, updateWorldData } from './database.js';
import { getPlayer, setPlayerPosition, updatePeers, setMovementEnabled } from './world.js';
// ... existing code ...
const DATABASE_UPDATE_INTERVAL = 500; // 2 times per second
const POSITION_TOLERANCE = 5; // Max distance before auto-correct
const ROW_SIZE_THRESHOLD_KB = 180; // Start sharding when a row reaches 180KB
const ROW_SIZE_THRESHOLD_BYTES = ROW_SIZE_THRESHOLD_KB * 1024;

let isDatabaseFrozen = false; // Moved to module scope to be accessible by message handler

// ... existing code ...
let playersData = {}; // This will now be an AGGREGATE of all records
let userIdToRecordId = new Map(); // Tracks which record each player belongs to

const COLLECTION_NAME = 'retroverse_state_v1';

function formatBytes(bytes, decimals = 2) {
// ... existing code ...
function calculateObjectSize(obj) {
// ... existing code ...
}

function updateDataInspector(element, states) {
    if (!states || states.length === 0) {
// ... existing code ...
        element.innerHTML = '<p>No data to inspect.</p>';
        return;
    }

    let totalCombinedSize = 0;
    let tableHTML = '';

    states.forEach((state, index) => {
        const recordSize = calculateObjectSize(state);
        totalCombinedSize += recordSize;

        tableHTML += `
            <h3>Record ${index + 1} (ID: ...${state.id.slice(-6)})</h3>
            <p>Total Row Size: <strong>${formatBytes(recordSize)}</strong></p>
            <table>
                <thead>
                    <tr><th>Column (Field)</th><th>Size</th></tr>
                </thead>
                <tbody>
        `;
        
        const sizeData = [];
        for (const key in state) {
            if (Object.hasOwnProperty.call(state, key) && !['id', 'created_at', 'username'].includes(key)) {
                const size = calculateObjectSize(state[key]);
                sizeData.push({ key, size });
            }
        }
        sizeData.sort((a, b) => b.size - a.size);

        for (const item of sizeData) {
            tableHTML += `<tr><td>${item.key}</td><td>${formatBytes(item.size)}</td></tr>`;
        }
        tableHTML += `</tbody></table><hr>`;
    });

    element.innerHTML = `<p><strong>Total Combined Size: ${formatBytes(totalCombinedSize)}</strong></p>${tableHTML}`;
}


export function handleHostMessage(event, room) {
// ... existing code ...
// ... existing code ...
            if (clientId === room.clientId) return;
            if (!userId) return;

            // Map clientId to userId when we first hear from them
// ... existing code ...
            if (!clientIdToUserId.has(clientId)) {
                console.log(`Mapping new connection: clientId ${clientId} to userId ${userId}`);
                clientIdToUserId.set(clientId, userId);
            }

            // The first time we see a player, they won't be in our map.
            // The main persistence loop will assign them to the active record.
            if (!userIdToRecordId.has(userId)) {
                console.log(`New player detected: ${userId}. They will be assigned to the active record on the next save.`);
            }

            // Validate position against stored position
            const storedData = playersData[userId];
// ... existing code ...
// ... existing code ...
export async function initHost(room, dataDisplayEl, inspectorTabEl) {
    console.log("Initializing Host...");
    const freezeBtn = document.getElementById('freeze-btn');
    const saveBtn = document.getElementById('save-btn');
    let gameStates = []; // Will hold all our records
    let lastSavedPlayersDataByRecord = new Map(); // Tracks changes per-record

    const allRecords = await initializeAndGetGameStates(room);
    if (!allRecords || allRecords.length === 0) {
        dataDisplayEl.value = "Error: Could not initialize or find game state records.";
        return;
    }
    gameStates = allRecords;

    // --- Data Aggregation and Mapping ---
    playersData = {}; // Reset before aggregating
    userIdToRecordId.clear();
    gameStates.forEach(record => {
        if (record.slot_1) {
            Object.assign(playersData, record.slot_1);
            for (const uid in record.slot_1) {
                userIdToRecordId.set(uid, record.id);
            }
            // Initialize last-saved state for this record
            lastSavedPlayersDataByRecord.set(record.id, JSON.parse(JSON.stringify(record.slot_1)));
        }
    });
    
    // Initialize world data on the first record if it doesn't exist
    const firstRecord = gameStates[0];
    if (!firstRecord.slot_0 || firstRecord.slot_0.seed === undefined) {
        await updateWorldData(room, firstRecord.id, { seed: 0 });
    }

    const currentUser = await window.websim.getCurrentUser();
// ... existing code ...
// ... existing code ...
// ... existing code ...
// ... existing code ...
// ... existing code ...
            // This is complex now. Saving requires re-sharding the data from the textarea.
            // This feature is temporarily disabled for simplicity with multi-record editing.
            alert('Manual saving via textarea is disabled in sharding mode. Use in-game mechanics.');
        } finally {
             saveBtn.textContent = 'Save Changes';
             saveBtn.disabled = true; // Always disable after attempt in this mode
        }
    });


    subscribeToAllGameStates(room, (states) => {
        if (!states || states.length === 0) {
            dataDisplayEl.value = "Waiting for game state...";
            updateDataInspector(inspectorTabEl, null);
            return;
        }

        gameStates = states; // Keep our local copy of states fresh
        
        // Always update the inspector tab, even when frozen.
        updateDataInspector(inspectorTabEl, states);

        // If the database is frozen for editing, do not accept any updates from the subscription.
// ... existing code ...
        if (isDatabaseFrozen) {
            return; 
        }

        // When not frozen, update our aggregate data structures.
        dataDisplayEl.value = JSON.stringify(states, null, 2);
        
        playersData = {}; // Reset before re-aggregating
        userIdToRecordId.clear();
        states.forEach(record => {
            if (record.slot_1) {
                Object.assign(playersData, record.slot_1);
                for (const uid in record.slot_1) {
                    userIdToRecordId.set(uid, record.id);
                }
                 lastSavedPlayersDataByRecord.set(record.id, JSON.parse(JSON.stringify(record.slot_1)));
            }
        });
    });

    // Main real-time update loop for host (sends data to players)
// ... existing code ...
// ... existing code ...
// ... existing code ...
    }, UPDATE_INTERVAL);

    // Separate, less frequent loop for database persistence and sharding
    setInterval(async () => {
        if (isDatabaseFrozen) return;
        
        // --- Sharding Logic ---
        let activeRecord = gameStates[gameStates.length - 1];
        const activeRecordSize = calculateObjectSize(activeRecord);

        if (activeRecordSize > ROW_SIZE_THRESHOLD_BYTES) {
            console.warn(`Active record size (${formatBytes(activeRecordSize)}) is over threshold. Creating new record...`);
            try {
                const initialState = { slot_0: {}, slot_1: {} }; // New records start clean
                const newRecord = await room.collection(COLLECTION_NAME).create(initialState);
                console.log("New record created successfully:", newRecord.id);
                gameStates.push(newRecord); // Add to our local list; subscription will formalize it.
                lastSavedPlayersDataByRecord.set(newRecord.id, {});
                activeRecord = newRecord; // The new record is now active.
            } catch (e) {
                console.error("Failed to create new shard record:", e);
            }
        }
        
        // --- Persistence Logic ---
        // 1. Assign new players to the active record
        for (const uid in playersData) {
            if (!userIdToRecordId.has(uid)) {
                userIdToRecordId.set(uid, activeRecord.id);
                console.log(`Assigned new player ${uid} to record ${activeRecord.id}`);
            }
        }

        // 2. Group players by their assigned record
        const playersByRecord = new Map();
        for (const [uid, recordId] of userIdToRecordId.entries()) {
            if (!playersByRecord.has(recordId)) {
                playersByRecord.set(recordId, {});
            }
            if(playersData[uid]) {
                playersByRecord.get(recordId)[uid] = playersData[uid];
            }
        }

        // 3. Compare and update each record if it has changed
        for (const [recordId, currentRecordPlayers] of playersByRecord.entries()) {
            const lastSaved = lastSavedPlayersDataByRecord.get(recordId) || {};
            if (JSON.stringify(currentRecordPlayers) !== JSON.stringify(lastSaved)) {
                console.log(`Player data for record ${recordId} has changed, updating database...`);
                updatePlayersData(room, recordId, currentRecordPlayers);
                lastSavedPlayersDataByRecord.set(recordId, JSON.parse(JSON.stringify(currentRecordPlayers)));
            }
        }
    }, DATABASE_UPDATE_INTERVAL);

    // Handle disconnections to clean up the map
// ... existing code ...

