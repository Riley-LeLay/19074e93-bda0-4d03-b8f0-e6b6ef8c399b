const handle = async (providedData) => {
  const lastModifiedDateTime = metadata.get("lastModifiedDateTime");
  const fetchData = {
    url: "accounts",
    method: "GET",
    qs: { $orderby: "lastModifiedDateTime", $top: 1000 },
  };

  if (lastModifiedDateTime) {
    fetchData.qs.$filter = `lastModifiedDateTime gt ${lastModifiedDateTime}`;
  }

  logger.log(fetchData);

  for await (const items of BC.universal.autoPaginationList({
    url: "accounts",
    method: "GET",
  })) {
    logger.log(items);

    const data = _.map(items.data.value, (item) => {
      return {
        external_id: _.get(item, "id"),
        code: _.get(item, "number"),
        name: _.get(item, "displayName"),
        status:
          ["Income", "_x0020_"].includes(item.category)
            ? "INACTIVE"
            : item.blocked == false && item.directPosting == true
            ? "ACTIVE"
            : "INACTIVE",
        account_type: _.get(item, "accountType"),
      };
    });

    logger.log(data);

    const result = await Zudello.account.updateOrCreate({ data });

    logger.log(result);

    if (result.success) {
      const zudStatus = _.get(result, "data.status");
      if (zudStatus === "partial" || zudStatus === "failure") {
        logger.error("Error received from Zudello:", result);
        return;
      }
      const lastObject = _.last(items.data.value);
      const updatedLastModifiedDateTime = lastObject
        ? lastObject.lastModifiedDateTime
        : null;

      if (updatedLastModifiedDateTime) {
        metadata.set("lastModifiedDateTime", updatedLastModifiedDateTime);
      }
    }
  }
};