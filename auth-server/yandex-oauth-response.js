async function readYandexJsonObject(response, responseName) {
    let data;
    try {
        data = await response.json();
    } catch {
        throw new Error(`Некорректный JSON в ответе Яндекса: ${responseName}`);
    }

    if (
        data === null ||
        typeof data !== 'object' ||
        Array.isArray(data)
    ) {
        throw new Error(`Некорректная структура ответа Яндекса: ${responseName}`);
    }

    return data;
}

module.exports = { readYandexJsonObject };
