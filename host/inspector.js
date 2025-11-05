import { formatBytes, calculateObjectSize } from './utils.js';

export function updateDataInspector(detailsElement, state) {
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
        <div class=\"inspector-table-container\">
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