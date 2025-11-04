import { initializeAndGetGameStates, subscribeToAllGameStates, updatePlayersData, updateWorldData } from './database.js';
import { getPlayer, setPlayerPosition, updatePeers, setMovementEnabled } from './world.js';

const UPDATE_INTERVAL = 200; // 5 times per second
const DATABASE_UPDATE_INTERVAL = 1000; // 1 time per second for persistence/migration logic
const POSITION_TOLERANCE = 5; // Max distance before auto-correct
const ROW_SIZE_THRESHOLD_KB = 190; // Start sharding/migration when a row reaches 190KB
const ROW_SIZE_THRESHOLD_BYTES = ROW_SIZE_THRESHOLD_KB * 1024;

let isDatabaseFrozen = false; 

const clientIdToUserId = new Map();
let playersData = {}; // This is an AGGREGATE of all player data from all records
let userIdToRecordId = new Map(); // Tracks which record each player's data is stored in
const COLLECTION_NAME = 'retroverse_state_v1';

function formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

function calculateObjectSize(obj) {
    if (obj === null || obj === undefined) {
        return 0;
    }
    const str = JSON.stringify(obj);
    // Note: This is an approximation. Actual storage size might differ slightly
    // due to encoding, but it's very close for UTF-8 which is what TextEncoder uses.
    return new TextEncoder().encode(str).length;
}

function updateDataInspector(detailsElement, state) {
    const scrollContainer = detailsElement.querySelector('.inspector-table-container');
    const scrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

    if (!state) {
        detailsElement.innerHTML = '<p>Select a record to inspect.</p>';
        return;
    }

    const recordSize = calculateObjectSize(state);
    let tableHTML = `
        <h3>Record Details (ID: ${state.id})</h3>
        <p>Total Row Size: <strong>${formatBytes(recordSize)}</strong></p>
        <div class="inspector-table-container">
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
    tableHTML += `</tbody></table></div>`;
    
    detailsElement.innerHTML = tableHTML;

    const newScrollContainer = detailsElement.querySelector('.inspector-table-container');
    if (newScrollContainer) {
        newScrollContainer.scrollTop = scrollTop;
    }
}


export function handleHostMessage(event, room) {
    if (isDatabaseFrozen) return; // Halt message processing when frozen

    const { data, clientId } = event; // Removed 'username' from destructuring, it's not on the event.
    const { type, position, userId } = data;
    
    switch (type) {
        case 'client_chat_message':
            if (data.message && data.userId) {
                let senderUsername = 'Unknown';

                // Priority 1: Use username from the message payload itself.
                if (data.username) {
                    senderUsername = data.username;
                } 
                // Priority 2 (Fallback): Use the live peers object.
                else if (room.peers[clientId] && room.peers[clientId].username) {
                    senderUsername = room.peers[clientId].username;
                }

                // Host validates the message and relays it in a structured object
                room.send({
                    type: 'validated_chat_message',
                    payload: {
                        senderId: data.userId,
                        senderName: senderUsername,
                        message: data.message,
                        timestamp: new Date().toISOString()
                    }
                });
            }
            break;

        case 'player_position_update':
            // Ignore position updates from self
            if (clientId === room.clientId) return;
            if (!userId) return;

            // Map clientId to userId when we first hear from them
            if (!clientIdToUserId.has(clientId)) {
                console.log(`Mapping new connection: clientId ${clientId} to userId ${userId}`);
                clientIdToUserId.set(clientId, userId);
            }
            
            // The first time we see a player, they won't be in our map.
            // The main persistence loop will assign them to the active record.
            if (!userIdToRecordId.has(userId)) {
                console.log(`New player detected: ${userId}. They will be assigned to an active record on the next save.`);
            }

            // Validate position against stored position
            const storedData = playersData[userId];
            if (storedData && storedData.position) {
                const dx = position.x - storedData.position.x;
                const dy = position.y - storedData.position.y;
                const dz = position.z - storedData.position.z;
                const distance = Math.sqrt(dx*dx + dy*dy + dz*dz);

                if (distance > POSITION_TOLERANCE) {
                    console.log(`Position mismatch for ${room.peers[clientId]?.username}. Distance: ${distance}. Auto-correcting...`);
                    // Send correction back to client
                    room.send({
                        type: 'position_correction',
                        position: storedData.position
                    }, clientId);
                    return; // Don't update with the incorrect position
                }
            }

            playersData[userId] = {
                username: room.peers[clientId]?.username,
                position,
                timestamp: new Date().toISOString()
            };
            break;
    }
}

export async function initHost(room, dataDisplayEl, inspectorTabEl, inspectorDetailsEl) {
    console.log("Initializing Host...");
    const freezeBtn = document.getElementById('freeze-btn');
    const saveBtn = document.getElementById('save-btn');
    const recordSelector = document.getElementById('record-selector');
    const inspectorRecordSelector = document.getElementById('inspector-record-selector');

    let gameStates = []; // Will hold all our records
    let lastSavedPlayersDataByRecord = new Map(); // Tracks changes per-record

    function updateRecordSelectors(states) {
        const selectedControlId = recordSelector.value;
        const selectedInspectorId = inspectorRecordSelector.value;
        
        recordSelector.innerHTML = '';
        inspectorRecordSelector.innerHTML = '';
        
        states.forEach((state, index) => {
            const option = document.createElement('option');
            option.value = state.id;
            option.textContent = `Row ${index + 1}`;
            recordSelector.appendChild(option.cloneNode(true));
            inspectorRecordSelector.appendChild(option);
        });

        recordSelector.value = states.some(s => s.id === selectedControlId) ? selectedControlId : (states.length > 0 ? states[0].id : '');
        inspectorRecordSelector.value = states.some(s => s.id === selectedInspectorId) ? selectedInspectorId : (states.length > 0 ? states[0].id : '');
        
        // Trigger change events to update displays
        recordSelector.dispatchEvent(new Event('change'));
        inspectorRecordSelector.dispatchEvent(new Event('change'));
    }

    recordSelector.addEventListener('change', () => {
        if (isDatabaseFrozen) return;
        const selectedId = recordSelector.value;
        const selectedState = gameStates.find(s => s.id === selectedId);
        if (selectedState) {
            const scrollTop = dataDisplayEl.scrollTop;
            dataDisplayEl.value = JSON.stringify(selectedState, null, 2);
            dataDisplayEl.scrollTop = scrollTop;
        }
    });

    inspectorRecordSelector.addEventListener('change', () => {
        const selectedId = inspectorRecordSelector.value;
        const selectedState = gameStates.find(s => s.id === selectedId);
        if (selectedState) {
            updateDataInspector(inspectorDetailsEl, selectedState);
        } else {
            updateDataInspector(inspectorDetailsEl, null);
        }
    });


    const allRecords = await initializeAndGetGameStates(room);
    if (!allRecords || allRecords.length === 0) {
        dataDisplayEl.value = "Error: Could not initialize or find game state records.";
        return;
    }
    gameStates = allRecords;
    updateRecordSelectors(gameStates);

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
        } else {
             lastSavedPlayersDataByRecord.set(record.id, {});
        }
    });
    
    // Initialize world data on the first record if it doesn't exist
    const firstRecord = gameStates[0];
    if (!firstRecord.slot_0 || firstRecord.slot_0.seed === undefined) {
        await updateWorldData(room, firstRecord.id, { seed: 0 });
    }

    const currentUser = await window.websim.getCurrentUser();
    const hostUserId = currentUser.id;

    // Load host's own position if it exists
    if (playersData[hostUserId]) {
        const savedPosition = playersData[hostUserId].position;
        if (savedPosition) {
            console.log('Host loading saved position:', savedPosition);
            setPlayerPosition(savedPosition);
        }
    }
    
    freezeBtn.addEventListener('click', () => {
        isDatabaseFrozen = !isDatabaseFrozen;
        setMovementEnabled(!isDatabaseFrozen); // Freeze host's movement

        // Broadcast the new game state to all clients
        room.send({
            type: 'game_state_change',
            frozen: isDatabaseFrozen
        });

        if (isDatabaseFrozen) {
            freezeBtn.textContent = 'Unlock';
            saveBtn.disabled = false;
            dataDisplayEl.readOnly = false;
            recordSelector.disabled = true; // Lock selector
            dataDisplayEl.style.boxShadow = 'inset 0 0 10px #ff0000'; // Indicate editing mode
        } else {
            freezeBtn.textContent = 'Freeze & Edit';
            saveBtn.disabled = true;
            dataDisplayEl.readOnly = true;
            recordSelector.disabled = false; // Unlock selector
            dataDisplayEl.style.boxShadow = 'inset 0 0 10px #00ff00'; // Back to normal
        }
    });

    saveBtn.addEventListener('click', async () => {
        const recordToSaveId = recordSelector.value;
        if (!recordToSaveId) {
            alert("No record selected to save.");
            return;
        }

        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
        try {
            const updatedState = JSON.parse(dataDisplayEl.value);
            // The payload should not contain read-only fields like id, created_at
            const payload = { ...updatedState };
            delete payload.id;
            delete payload.created_at;
            delete payload.username;

            await room.collection(COLLECTION_NAME).update(recordToSaveId, payload);
            alert(`Record ${recordToSaveId.slice(-6)} saved successfully!`);
            
            // --- Post-Save State Synchronization ---
            const savedRecordIndex = gameStates.findIndex(s => s.id === recordToSaveId);
            if (savedRecordIndex === -1) {
                console.error("Saved record not found in local state. This shouldn't happen.");
                return;
            }

            // 1. Update the local in-memory player data for the affected record.
            if (payload.slot_1) {
                const oldRecordPlayers = gameStates[savedRecordIndex].slot_1 || {};
                // Remove old players from aggregate data
                for(const uid in oldRecordPlayers) {
                    delete playersData[uid];
                }
                // Add new/updated players to aggregate data
                Object.assign(playersData, payload.slot_1);
                lastSavedPlayersDataByRecord.set(recordToSaveId, JSON.parse(JSON.stringify(payload.slot_1)));
            }

            // 2. Reflect the saved state back into the textarea immediately.
            const displayState = {
                ...gameStates[savedRecordIndex],
                ...payload
            };
            gameStates[savedRecordIndex] = displayState; // Update local states array
            dataDisplayEl.value = JSON.stringify(displayState, null, 2);

            // 3. Auto-correction logic based on this new truth
            if (payload.slot_1) {
                console.log("Applying saved state and sending position corrections...");
                const newPlayersData = payload.slot_1;
                
                const userIdToClientId = new Map();
                for (const [clientId, userId] of clientIdToUserId.entries()) {
                    userIdToClientId.set(userId, clientId);
                }
                
                for(const userId in newPlayersData) {
                    const clientId = userIdToClientId.get(userId);

                    // Correction for the HOST player
                    if (userId === hostUserId) {
                        const newPosition = newPlayersData[userId].position;
                        if(newPosition) {
                            console.log(`Correcting host's own position to:`, newPosition);
                            setPlayerPosition(newPosition);
                        }
                        continue; // Host is handled, move to next player
                    }
                    
                    if (clientId && room.peers[clientId]) {
                        const newPosition = newPlayersData[userId].position;
                        if(newPosition) {
                            console.log(`Sending position correction to ${room.peers[clientId].username} (User ID: ${userId})`);
                            room.send({
                                type: 'position_correction',
                                position: newPosition
                            }, clientId);
                        }
                    }
                }
            }


            // 4. Finally, re-lock and unfreeze the game
            isDatabaseFrozen = false;
            setMovementEnabled(true); // Unfreeze host's movement
            freezeBtn.textContent = 'Freeze & Edit';
            dataDisplayEl.readOnly = true;
            recordSelector.disabled = false; // Unlock selector
            dataDisplayEl.style.boxShadow = 'inset 0 0 10px #00ff00';

            // Also notify clients that the game is unfrozen
            room.send({
                type: 'game_state_change',
                frozen: false
            });
            
        } catch (error) {
            console.error("Error saving game state:", error);
            alert("Invalid JSON. Could not save changes. Check console for details.");
        } finally {
             saveBtn.textContent = 'Save Changes';
             if(isDatabaseFrozen) {
                 saveBtn.disabled = false;
             } else {
                 saveBtn.disabled = true;
             }
        }
    });


    subscribeToAllGameStates(room, (states) => {
        if (!states || states.length === 0) {
            dataDisplayEl.value = "Waiting for game state...";
            updateDataInspector(inspectorDetailsEl, null);
            return;
        }
        
        const wasFrozen = isDatabaseFrozen;
        if (wasFrozen) isDatabaseFrozen = false; // Temporarily unfreeze for updates

        gameStates = states; // Keep our local copy of states fresh
        updateRecordSelectors(states);
        
        if (wasFrozen) {
            isDatabaseFrozen = true; // Re-freeze if it was frozen
            return; // Don't overwrite textarea if user is editing
        }
        
        // If not frozen, update our aggregate data structures.
        playersData = {}; // Reset before re-aggregating
        userIdToRecordId.clear();
        states.forEach(record => {
            const recordPlayers = record.slot_1 || {};
            Object.assign(playersData, recordPlayers);
            for (const uid in recordPlayers) {
                userIdToRecordId.set(uid, record.id);
            }
            if(!lastSavedPlayersDataByRecord.has(record.id)) {
                lastSavedPlayersDataByRecord.set(record.id, JSON.parse(JSON.stringify(recordPlayers)));
            }
        });
    });

    // Main real-time update loop for host (sends data to players)
    setInterval(() => {
        if (isDatabaseFrozen) return; // Don't send updates when frozen

        // 1. Update host's own data in memory
        const hostPlayer = getPlayer();
        if (hostPlayer) {
            playersData[hostUserId] = {
                username: currentUser.username,
                position: {
                    x: hostPlayer.position.x,
                    y: hostPlayer.position.y,
                    z: hostPlayer.position.z,
                },
                timestamp: new Date().toISOString()
            };
        }

        // 2. Build the list of players to render and broadcast.
        // We will show all players from the database (`playersData`),
        // and later filter what we broadcast to only those connected.
        const allKnownPlayers = { ...playersData };

        const connectedPlayersForBroadcast = {};
        const connectedClientIds = new Set(Object.keys(room.peers));
        
        // Ensure host is always included in broadcast
        if (playersData[hostUserId]) {
            connectedPlayersForBroadcast[hostUserId] = playersData[hostUserId];
        }

        // Add other connected peers to the broadcast list
        for (const clientId of connectedClientIds) {
            if (clientId === room.clientId) continue; // Skip self (host)
            const userId = clientIdToUserId.get(clientId);
            if (userId && playersData[userId]) {
                 connectedPlayersForBroadcast[userId] = playersData[userId];
            }
        }
        
        // 3. Broadcast the connected player state and update the host's local view
        // The broadcast only contains currently connected players.
        room.send({
            type: 'players_state_update',
            players: connectedPlayersForBroadcast
        });
        
        // The host's renderer gets the data for ALL known players.
        updatePeers(allKnownPlayers, hostUserId);

    }, UPDATE_INTERVAL);

    // Separate, less frequent loop for database persistence, sharding, and migration
    setInterval(async () => {
        if (isDatabaseFrozen) return;

        let activeRecord = gameStates.length > 0 ? gameStates[gameStates.length - 1] : null;

        // --- Migration Logic ---
        // Check all records for size violation and migrate if necessary
        for (const record of [...gameStates]) { // Iterate on a copy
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

                // Sort players by timestamp, oldest first
                const sortedPlayers = playerIds.map(id => ({ id, ...playersInRecord[id] }))
                    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

                // Move half of the players
                const playersToMoveCount = Math.ceil(sortedPlayers.length / 2);
                const playersToMove = sortedPlayers.slice(0, playersToMoveCount);
                const playersToKeep = sortedPlayers.slice(playersToMoveCount);

                let destinationRecord = activeRecord;

                // If the destination is the same as the source, we must create a new record.
                if (destinationRecord && destinationRecord.id === record.id) {
                    console.log("Active record is full. Creating a new record to be the migration target.");
                    try {
                        const newRecord = await room.collection(COLLECTION_NAME).create({ slot_0: {}, slot_1: {} });
                        gameStates.push(newRecord);
                        lastSavedPlayersDataByRecord.set(newRecord.id, {});
                        destinationRecord = newRecord;
                        activeRecord = newRecord; // The new record is now active
                    } catch (e) {
                        console.error("Failed to create new shard record for migration:", e);
                        break; // Stop this cycle, try again later
                    }
                }
                
                // Prepare the updated data for both records
                const newSourcePlayers = playersToKeep.reduce((acc, p) => { acc[p.id] = { username: p.username, position: p.position, timestamp: p.timestamp }; return acc; }, {});
                
                const destinationPlayers = { ...(destinationRecord.slot_1 || {}) };
                playersToMove.forEach(p => {
                    destinationPlayers[p.id] = { username: p.username, position: p.position, timestamp: p.timestamp };
                });

                console.log(`Migrating ${playersToMove.length} players from ${record.id} to ${destinationRecord.id}.`);

                // Update database
                await Promise.all([
                    updatePlayersData(room, record.id, newSourcePlayers),
                    updatePlayersData(room, destinationRecord.id, destinationPlayers)
                ]);

                // Update local state to reflect the migration
                playersToMove.forEach(p => userIdToRecordId.set(p.id, destinationRecord.id));
                // Subscription will handle updating local state, but we can prime it
                record.slot_1 = newSourcePlayers;
                destinationRecord.slot_1 = destinationPlayers;
                lastSavedPlayersDataByRecord.set(record.id, JSON.parse(JSON.stringify(newSourcePlayers)));
                lastSavedPlayersDataByRecord.set(destinationRecord.id, JSON.parse(JSON.stringify(destinationPlayers)));

                console.log("Migration complete for this cycle.");
                break; // Handle one migration per interval to avoid cascades.
            }
        }

        // --- Sharding for New Players ---
        // After potential migration, re-evaluate active record for new player assignment
        activeRecord = gameStates.length > 0 ? gameStates[gameStates.length - 1] : null;
        if (activeRecord) {
             const activeRecordSize = calculateObjectSize(activeRecord);
             if (activeRecordSize > ROW_SIZE_THRESHOLD_BYTES) {
                console.warn(`Active record size (${formatBytes(activeRecordSize)}) is over threshold. Creating new record for new players...`);
                try {
                    const newRecord = await room.collection(COLLECTION_NAME).create({ slot_0: {}, slot_1: {} });
                    gameStates.push(newRecord);
                    lastSavedPlayersDataByRecord.set(newRecord.id, {});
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
        for (const uid in playersData) {
            if (!userIdToRecordId.has(uid)) {
                userIdToRecordId.set(uid, activeRecord.id);
                console.log(`Assigned new player ${uid} to active record ${activeRecord.id}`);
            }
        }

        // 2. Group players by their assigned record for saving
        const playersByRecord = new Map();
        for (const [uid, recordId] of userIdToRecordId.entries()) {
            if (!playersByRecord.has(recordId)) {
                playersByRecord.set(recordId, {});
            }
            if(playersData[uid]) {
                playersByRecord.get(recordId)[uid] = playersData[uid];
            }
        }

        // 3. Compare and update each record if its data has changed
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
    room.subscribePresence((presence) => {
        const connectedClientIds = new Set(Object.keys(presence));
        for (const [clientId, userId] of clientIdToUserId.entries()) {
            if (!connectedClientIds.has(clientId)) {
                console.log(`Peer disconnected. Removing mapping for client ${clientId} (user ${userId})`);
                clientIdToUserId.delete(clientId);
            }
        }
    });
}