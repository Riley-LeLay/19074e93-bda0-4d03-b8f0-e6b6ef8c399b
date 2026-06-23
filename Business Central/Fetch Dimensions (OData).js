const handle = async (providedData) => {
  const dimensionsFetchData = {
    url: "dimensions",
    method: "GET",
  };

  logger.info("Dimensions Fetch Data", dimensionsFetchData);

  const dimensions = await BC.universal.list(dimensionsFetchData);
  logger.info("Dimensions Response", {
    success: dimensions?.success,
    count: _.get(dimensions, "data.value", []).length,
  });

  if (!dimensions?.success || !Array.isArray(dimensions?.data?.value)) {
    logger.error("Failed to fetch dimensions", dimensions);
    return;
  }

  const dimensionsById = _.keyBy(dimensions.data.value, "id");
  const lastModifiedDateTime = metadata.get("lastModifiedDateTime");
  const fetchData = {
    url: "dimensionValues",
    method: "GET",
    qs: { $orderby: "lastModifiedDateTime", $top: 100 },
  };

  if (lastModifiedDateTime) {
    fetchData.qs.$filter = `lastModifiedDateTime gt ${lastModifiedDateTime}`;
  }

  logger.info("Run Start", { lastModifiedDateTime });
  logger.info("Dimension Values Fetch Data", fetchData);

  const changedRows = [];
  let maxLastModifiedDateTime = lastModifiedDateTime || null;

  for await (const items of BC.universal.autoPaginationList(fetchData)) {
    if (!items?.success || !Array.isArray(items?.data?.value)) {
      logger.error("Delta request failed or returned unexpected shape", items);
      return;
    }

    logger.info("Dimension Values Page", {
      count: items.data.value.length,
    });

    for (const item of items.data.value) {
      // API row key part 1: resolve dimensionId -> dimensionCode (e.g. CUSTOMER, VENDOR).
      const dimensionCode = _.get(dimensionsById[item.dimensionId], "code");
      if (!dimensionCode) {
        continue;
      }

      changedRows.push({ ...item, dimensionCode });

      const changedAt = _.get(item, "lastModifiedDateTime");
      if (
        changedAt &&
        (!maxLastModifiedDateTime || changedAt > maxLastModifiedDateTime)
      ) {
        maxLastModifiedDateTime = changedAt;
      }
    }
  }

  if (!changedRows.length) {
    logger.info("No Changed Dimension Values", { lastModifiedDateTime });
    return;
  }

  const changedCodesByDimension = {};
  for (const row of changedRows) {
    // API row key part 2: keep changed value codes under each dimensionCode.
    // Final changed key shape is effectively: dimensionCode + code.
    if (!changedCodesByDimension[row.dimensionCode]) {
      changedCodesByDimension[row.dimensionCode] = new Set();
    }
    changedCodesByDimension[row.dimensionCode].add(row.code);
  }

  logger.info("Changed Dimension Values", {
    count: changedRows.length,
    dimensionCounts: _.mapValues(
      changedCodesByDimension,
      (changedCodes) => changedCodes.size,
    ),
    maxLastModifiedDateTime,
  });

  const changedRowsByDimension = _.groupBy(changedRows, "dimensionCode");

  // One request per dimension: combined `Dimension_Code eq '…' or …` filters hit BC
  // "more than one range" on Dimension Value. Essentially, doesn't support multi-or.
  for (const dimensionCode of Object.keys(changedCodesByDimension)) {
    const metafield = metadata.get("dimension_" + dimensionCode, "");
    if (!metafield) {
      logger.info("Dimension Mapping Skipped", {
        dimensionCode,
        reason: "Missing dimension metadata mapping",
      });
      continue;
    }

    const escapedDimensionCode = dimensionCode.replace(/'/g, "''");
    const odataFetchData = {
      url: "DimensionValues",
      method: "GET",
      qs: {
        $filter: `Dimension_Code eq '${escapedDimensionCode}'`,
        $top: 100,
      },
    };

    logger.info("OData Enrichment Fetch Data", {
      dimensionCode,
      changedCodeCount: changedCodesByDimension[dimensionCode].size,
      fetchData: odataFetchData,
    });

    const blockedByCompositeKey = {};
    let enrichedCount = 0;
    for await (const items of BC.universalOData.autoPaginationList(
      odataFetchData,
    )) {
      if (!items?.success || !Array.isArray(items?.data?.value)) {
        logger.error(
          "OData enrichment request failed or returned unexpected shape",
          items,
        );
        return;
      }

      for (const item of items.data.value) {
        const code = _.get(item, "Code");
        // Cross-endpoint match:
        // - API item.code must equal OData item.Code
        // - API-resolved dimensionCode must equal OData item.Dimension_Code (via query filter)
        if (!changedCodesByDimension[dimensionCode].has(code)) {
          continue;
        }

        const key = `${dimensionCode}::${code}`;
        blockedByCompositeKey[key] = _.get(item, "Blocked", false) === true;
        enrichedCount += 1;
      }
    }

    logger.info("OData Enrichment Result", {
      dimensionCode,
      matchedCount: enrichedCount,
    });

    const data = _.map(changedRowsByDimension[dimensionCode], (item) => {
      const key = `${dimensionCode}::${item.code}`;
      const blocked = blockedByCompositeKey[key] === true;

      return {
        external_id: _.get(item, "id"),
        code: _.get(item, "code"),
        name: _.get(item, "displayName"),
        status: blocked ? "INACTIVE" : "ACTIVE",
      };
    });

    logger.info("Zudello Dimension Payload", {
      dimensionCode,
      metafield,
      count: data.length,
    });

    let result;
    switch (_.toUpper(metafield)) {
      case "PROJECT": {
        result = await Zudello.project.updateOrCreate({ data });
        break;
      }
      case "DEPARTMENT": {
        result = await Zudello.department.updateOrCreate({ data });
        break;
      }
      case "COST_CENTRE": {
        result = await Zudello.costCentre.updateOrCreate({ data });
        break;
      }
      case "COST_TYPE": {
        result = await Zudello.costType.updateOrCreate({ data });
        break;
      }
      case "LOCATION": {
        result = await Zudello.location.updateOrCreate({ data });
        break;
      }
      default:
        continue;
    }

    logger.info("Zudello Dimension Response", {
      dimensionCode,
      metafield,
      success: result?.success,
      status: _.get(result, "data.status"),
      resourceCount: _.get(result, "data.resources", []).length,
    });

    if (!result?.success) {
      logger.error("Error received from Zudello:", result);
      return;
    }

    const zudStatus = _.get(result, "data.status");
    if (zudStatus === "partial" || zudStatus === "failure") {
      logger.error("Error received from Zudello:", result);
      return;
    }
  }

  if (
    maxLastModifiedDateTime &&
    maxLastModifiedDateTime !== lastModifiedDateTime
  ) {
    logger.info("Checkpoint Update", {
      from: lastModifiedDateTime,
      to: maxLastModifiedDateTime,
    });
    metadata.set("lastModifiedDateTime", maxLastModifiedDateTime);
  }
};
