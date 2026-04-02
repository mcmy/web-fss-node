'use strict';

function normalizeRanges(rawRanges, fileSize) {
  const ranges = [];
  if (!Array.isArray(rawRanges)) {
    return ranges;
  }

  for (const item of rawRanges) {
    if (!Array.isArray(item) || item.length !== 2) {
      continue;
    }

    let start = Number.parseInt(item[0], 10);
    let end = Number.parseInt(item[1], 10);

    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      continue;
    }

    if (start < 0) {
      start = 0;
    }
    if (end < 0) {
      end = 0;
    }
    if (start >= end) {
      continue;
    }
    if (start >= fileSize) {
      continue;
    }
    if (end > fileSize) {
      end = fileSize;
    }

    ranges.push([start, end]);
  }

  if (ranges.length === 0) {
    return [];
  }

  ranges.sort((a, b) => {
    if (a[0] !== b[0]) {
      return a[0] - b[0];
    }
    return a[1] - b[1];
  });

  const merged = [ranges[0].slice()];
  for (const [start, end] of ranges.slice(1)) {
    const last = merged[merged.length - 1];
    if (start <= last[1]) {
      if (end > last[1]) {
        last[1] = end;
      }
    } else {
      merged.push([start, end]);
    }
  }

  return merged;
}

function addRange(ranges, start, end, fileSize) {
  const raw = Array.isArray(ranges) ? ranges.map((item) => Array.from(item)) : [];
  raw.push([start, end]);
  return normalizeRanges(raw, fileSize);
}

function countCoveredBytes(ranges) {
  let total = 0;
  if (!Array.isArray(ranges)) {
    return total;
  }

  for (const item of ranges) {
    if (!Array.isArray(item) || item.length !== 2) {
      continue;
    }
    const start = Number.parseInt(item[0], 10);
    const end = Number.parseInt(item[1], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      continue;
    }
    if (end > start) {
      total += end - start;
    }
  }

  return total;
}

function rangeIsCovered(ranges, start, end) {
  if (!Array.isArray(ranges)) {
    return false;
  }

  for (const item of ranges) {
    if (!Array.isArray(item) || item.length !== 2) {
      continue;
    }
    const currentStart = Number.parseInt(item[0], 10);
    const currentEnd = Number.parseInt(item[1], 10);
    if (!Number.isFinite(currentStart) || !Number.isFinite(currentEnd)) {
      continue;
    }

    if (currentStart <= start && currentEnd >= end) {
      return true;
    }
  }

  return false;
}

function isUploadComplete(ranges, fileSize) {
  if (fileSize === 0) {
    return true;
  }

  if (!Array.isArray(ranges) || ranges.length !== 1) {
    return false;
  }

  const only = ranges[0];
  if (!Array.isArray(only) || only.length !== 2) {
    return false;
  }

  return Number.parseInt(only[0], 10) === 0 && Number.parseInt(only[1], 10) === fileSize;
}

function parseSingleRangeHeader(rangeHeader, fileSize) {
  if (!rangeHeader) {
    throw new Error('missing range header');
  }

  const sepIndex = rangeHeader.indexOf('=');
  if (sepIndex <= 0) {
    throw new Error('unsupported range unit');
  }

  const unit = rangeHeader.slice(0, sepIndex).trim().toLowerCase();
  const value = rangeHeader.slice(sepIndex + 1).trim();

  if (unit !== 'bytes') {
    throw new Error('unsupported range unit');
  }
  if (!value || value.includes(',')) {
    throw new Error('only single range is supported');
  }

  const dashIndex = value.indexOf('-');
  if (dashIndex < 0) {
    throw new Error('invalid range format');
  }

  const startText = value.slice(0, dashIndex);
  const endText = value.slice(dashIndex + 1);

  if (startText === '') {
    if (endText === '') {
      throw new Error('invalid suffix range');
    }
    let suffix = Number.parseInt(endText, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      throw new Error('invalid suffix value');
    }
    if (suffix > fileSize) {
      suffix = fileSize;
    }
    return [fileSize - suffix, fileSize];
  }

  const start = Number.parseInt(startText, 10);
  if (!Number.isFinite(start)) {
    throw new Error('invalid range format');
  }
  if (start < 0) {
    throw new Error('start cannot be negative');
  }
  if (start >= fileSize) {
    throw new Error('start out of bounds');
  }

  let end;
  if (endText === '') {
    end = fileSize;
  } else {
    const endInclusive = Number.parseInt(endText, 10);
    if (!Number.isFinite(endInclusive)) {
      throw new Error('invalid range format');
    }
    if (endInclusive < start) {
      throw new Error('invalid inclusive end');
    }
    end = endInclusive + 1;
  }

  if (end > fileSize) {
    end = fileSize;
  }
  if (end <= start) {
    throw new Error('invalid range size');
  }

  return [start, end];
}

module.exports = {
  addRange,
  countCoveredBytes,
  isUploadComplete,
  normalizeRanges,
  parseSingleRangeHeader,
  rangeIsCovered,
};
